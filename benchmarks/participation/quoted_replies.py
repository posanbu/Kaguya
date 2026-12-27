"""从明确引用构造真实发言时点的条件回放，仅供离线分析。

speaker_context 只读发言前同群可见的历史，复用 Corpus 的接收顺序、去重和撤回。
prepare_quoted_replies 将已知发言人交给输入侧，把引用对象、实际发言和时间放在参考侧。
没有任何发言意愿标签，不读取凭据、不联网、不调用模型。
"""
from __future__ import annotations

from collections import Counter, defaultdict
from statistics import median

from core import Corpus, SECOND, digest, encoded, scope_key, timestamp


def speaker_context(history: list[dict], speaker: str, size: int) -> dict:
    """近期窗口和既往双向引用都独立于待预测的引用对象。"""
    recent = history[-size:]
    prior = history[:-size]
    available = {m["recordId"]: m for m in history if not m["retracted"]}
    own = [m for m in available.values() if m["senderId"] == speaker]
    lengths = [len(m["text"]) for m in own if m["text"]]
    others = {m["senderId"] for m in recent if not m["retracted"]} - {speaker}
    links = Counter()
    exchanges = []
    recent_ids = {m["recordId"] for m in recent}
    for message in available.values():
        source = available.get(message["replySourceId"])
        if source is None:
            continue
        sender, recipient = message["senderId"], source["senderId"]
        if sender == recipient or speaker not in (sender, recipient):
            continue
        links[sender, recipient] += 1
        if (message["recordId"] not in recent_ids
                and (sender in others or recipient in others)):
            exchanges.append({"source": source, "reply": message})
    return {
        "recentMessages": recent,
        "speakerHistory": [m for m in prior if not m["retracted"] and m["senderId"] == speaker][-8:],
        "speakerStats": {"messages": len(own), "medianTextLength": median(lengths) if lengths else None},
        "previousExchanges": exchanges[-4:],
        "relationships": [{"other": user, "quotedBySpeaker": links[speaker, user],
                           "quotedSpeaker": links[user, speaker]} for user in sorted(others)],
    }


def _next_messages(messages: list[dict], index: int, block_end: int) -> tuple[list, list]:
    """首个其他账号发言后只保留时序和来源，不将交错消息并入本人的连续发言。"""
    first = messages[index]
    consecutive, interleaved = [], []
    for j in range(index + 1, len(messages)):
        event = messages[j]
        elapsed = event["_time"] - first["_time"]
        if event["_time"] >= block_end or elapsed > 30 * SECOND:
            break
        timing = {"recordId": event["recordId"], "afterFirstSeconds": elapsed / SECOND}
        if interleaved or event["senderId"] != first["senderId"]:
            interleaved.append({**timing, "senderId": event["senderId"]})
        else:
            consecutive.append({**timing, "text": event["text"], "mediaTypes": event["mediaTypes"],
                                "replyTo": event["replyTo"]})
    return consecutive, interleaved


def prepare_quoted_replies(corpus: Corpus) -> tuple[list, list, dict]:
    targets = {(scope_key(t["scope"]), t["userId"]) for t in corpus.config["targets"]}
    blocks = [(timestamp(b["start"]), timestamp(b["end"]), b) for b in corpus.config["blocks"]]
    groups = defaultdict(list)
    for message in corpus.messages:
        groups[scope_key(message["scope"])].append(message)
    counts = Counter(samples=0, quoted=0, unknownReference=0, retractedSource=0,
                     selfQuote=0, outsideBlocks=0, nextObserved=0, resumedAfterOthers=0,
                     sourceOutsideRecent=0)
    inputs, references = [], []
    for key, messages in groups.items():
        for i, reply in enumerate(messages):
            scope, speaker, link = reply["scope"], reply["senderId"], reply["replyTo"]
            if not link or (key, speaker) not in targets or speaker == scope["accountId"]:
                continue
            counts["quoted"] += 1
            block = next(((end, b) for start, end, b in blocks if start <= reply["_time"] < end), None)
            if block is None:
                counts["outsideBlocks"] += 1
                continue
            end, spec = block
            # 相同时间也只读更早的接收序号。未来的撤回、昵称或迟到引用不回填。
            history = corpus.snapshot(scope, reply["_time"], reply["captureSeq"] - 1)
            source = next((m for m in reversed(history)
                           if m["platformMessageId"] == link["platformMessageId"]), None)
            if not source or scope_key(link["scope"]) != key:
                counts["unknownReference"] += 1
                continue
            if source["retracted"]:
                counts["retractedSource"] += 1
                continue
            if source["senderId"] == speaker:
                counts["selfQuote"] += 1
                continue
            last = history[-1]
            context = speaker_context(history, speaker, corpus.config["recentMessages"])
            sample = {"scope": scope, "speaker": speaker, **context}
            sample_id = digest(encoded(sample))
            inputs.append({"id": sample_id, **sample})
            following, interleaved = _next_messages(messages, i, end)
            horizon = reply["_time"] + 30 * SECOND
            followup_covered = (horizon < end and corpus.covered_point(scope, reply["_time"])
                                and corpus.continuous_end(scope, reply["_time"], horizon) == horizon)
            in_recent = any(m["recordId"] == source["recordId"] for m in context["recentMessages"])
            start = timestamp(source["receivedAt"])
            covered = (corpus.covered_point(scope, start)
                       and corpus.continuous_end(scope, start, reply["_time"]) == reply["_time"])
            references.append({
                "id": sample_id, "split": spec["split"], "blockId": spec["id"],
                "recordId": reply["recordId"], "sourceId": source["recordId"],
                "sourceInRecent": in_recent, "text": reply["text"], "mediaTypes": reply["mediaTypes"],
                "afterSourceSeconds": (reply["_time"] - start) / SECOND,
                "afterLastMessageSeconds": (reply["_time"] - timestamp(last["receivedAt"])) / SECOND,
                "sourceToReplyCovered": covered, "nextObserved": following,
                "interleavedObserved": interleaved, "followupWindowCovered": followup_covered,
            })
            counts["samples"] += 1
            counts["nextObserved"] += bool(following)
            counts["resumedAfterOthers"] += any(m["senderId"] == speaker for m in interleaved)
            counts["sourceOutsideRecent"] += not in_recent
    return inputs, references, dict(counts)
