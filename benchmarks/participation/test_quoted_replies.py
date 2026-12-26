"""离线回归输入前缀、双向引用、真实时点和参考隔离。只用内存事件及临时目录。"""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from bench import evaluate, preview, quoted_replies, read_rows
from core import Corpus, encoded
from quoted_replies import prepare_quoted_replies
from test_core import at, config, coverage, event, scope


def quote(seq, seconds, source, sender="a", **kwargs):
    return event(seq, seconds, sender, replyTo={"scope": scope(), "platformMessageId": f"m{source}"}, **kwargs)


def capture(events, size=20, targets=None):
    return prepare_quoted_replies(Corpus(events, dict(config(targets), recentMessages=size)))


class QuotedRepliesTests(unittest.TestCase):
    def test_only_the_speaker_is_conditioned_not_the_chosen_source_or_future(self):
        prefix = [event(1, 0, "b"), event(2, 4, "c"), event(3, 5, "a", senderName="before")]
        a, refs, _ = capture(prefix + [quote(4, 7, 1, text="hidden", senderName="future"),
                                        event(5, 10, "a", text="later"), coverage()])
        b, different, _ = capture(prefix + [quote(4, 50, 2, text="another")])
        self.assertEqual(a, b)
        for marker in ("hidden", "future", "later", "afterSourceSeconds", "sourceInRecent"):
            self.assertNotIn(marker, str(a))
        self.assertEqual([item["senderName"] for item in a[0]["recentMessages"]], [None, None, "before"])
        self.assertEqual(refs[0]["afterSourceSeconds"], 7)
        self.assertEqual(refs[0]["afterLastMessageSeconds"], 2)
        self.assertEqual(refs[0]["nextObserved"][0]["afterFirstSeconds"], 3)
        self.assertTrue(refs[0]["sourceToReplyCovered"])
        self.assertFalse(different[0]["sourceToReplyCovered"])
        self.assertNotEqual(refs[0]["sourceId"], different[0]["sourceId"])

    def test_relationships_and_examples_only_use_prior_visible_interactions(self):
        events = [event(1, 0, "b"), quote(2, 1, 1), quote(3, 2, 2, "b"),
                  event(4, 3, "c"), event(5, 4, "b"), quote(6, 4, 1)]
        inputs, refs, counts = capture(events, 2)
        self.assertEqual(counts["samples"], 2)
        self.assertEqual(counts["sourceOutsideRecent"], 1)
        self.assertEqual(refs[-1]["afterLastMessageSeconds"], 0)
        self.assertFalse(refs[-1]["sourceInRecent"])
        sample = inputs[-1]
        self.assertEqual([m["recordId"] for m in sample["recentMessages"]], ["r4", "r5"])
        self.assertEqual([m["recordId"] for m in sample["speakerHistory"]], ["r2"])
        self.assertEqual(len(sample["previousExchanges"]), 2)
        self.assertEqual(sample["relationships"], [
            {"other": "b", "quotedBySpeaker": 1, "quotedSpeaker": 1},
            {"other": "c", "quotedBySpeaker": 0, "quotedSpeaker": 0}])
        self.assertEqual(inputs[0]["speakerStats"], {"messages": 0, "medianTextLength": None})

    def test_dedup_scope_self_late_and_retracted_sources(self):
        recalled = dict(event(4, 4), eventType="recall", platformMessageId="m1")
        cross = quote(8, 8, 1)
        cross["replyTo"]["scope"] = scope("other")
        duplicate = dict(quote(2, 2, 1), recordId="dup", captureSeq=3)
        events = [event(1, 1, "b", text="withdrawn"), quote(2, 2, 1), duplicate, recalled,
                  quote(5, 5, 1), quote(6, 6, 2), quote(7, 7, 9), cross,
                  event(9, 9, "c"), quote(10, 10, 9)]
        inputs, _, counts = capture(events)
        self.assertIn("withdrawn", str(inputs[0]))
        self.assertNotIn("withdrawn", str(inputs[1]))
        self.assertEqual(counts["quoted"], 6)
        self.assertEqual(counts["samples"], 2)
        self.assertEqual(counts["unknownReference"], 2)
        self.assertEqual(counts["selfQuote"], 1)
        self.assertEqual(counts["retractedSource"], 1)

    def test_other_scopes_do_not_break_or_extend_a_run(self):
        targets = [{"scope": scope(g), "userId": "a"} for g in ("group-a", "group-b")]
        events = [event(1, 0, "b"), quote(2, 1, 1), event(3, 2, "a", group="group-b"),
                  event(4, 31), event(5, 32), event(6, 40, "b"), quote(7, 590, 6),
                  event(8, 600), quote(9, 601, 6), event(10, 602, "b"), event(11, 603),
                  quote(12, 1900, 1)]
        _, refs, counts = capture(events, targets=targets)
        self.assertEqual(counts["outsideBlocks"], 1)
        self.assertEqual([x["recordId"] for x in refs[0]["nextObserved"]], ["r4"])
        self.assertEqual([x["nextObserved"] for x in refs[1:]], [[], []])
        self.assertEqual(refs[-1]["split"], "dev")
        self.assertEqual(refs[1]["interleavedObserved"], [])
        self.assertEqual([x["recordId"] for x in refs[2]["interleavedObserved"]], ["r10", "r11"])
        self.assertEqual(counts["resumedAfterOthers"], 1)

    def test_interleaved_replies_stay_on_the_reference_side(self):
        targets = [{"scope": scope(g), "userId": "a"} for g in ("group-a", "group-b")]
        before = [event(1, 0, "b"), quote(2, 1, 1)]
        events = before + [event(3, 1), event(4, 1, "c", text="unseen", senderName="later"),
                           event(5, 2, "a", group="group-b"), event(6, 3, "b"),
                           event(7, 31, "a", text="came-back"), event(8, 32), coverage()]
        inputs, refs, counts = capture(events, targets=targets)
        self.assertEqual(inputs, capture(before, targets=targets)[0])
        ref = refs[0]
        self.assertEqual([x["recordId"] for x in ref["nextObserved"]], ["r3"])
        self.assertEqual(ref["interleavedObserved"], [
            {"recordId": "r4", "senderId": "c", "afterFirstSeconds": 0},
            {"recordId": "r6", "senderId": "b", "afterFirstSeconds": 2},
            {"recordId": "r7", "senderId": "a", "afterFirstSeconds": 30},
        ])
        self.assertNotIn("unseen", str(ref))
        self.assertTrue(ref["followupWindowCovered"])
        self.assertEqual(counts["resumedAfterOthers"], 1)
        self.assertEqual(counts["nextObserved"], 1)

    def test_coverage_gap_and_split_cannot_establish_a_complete_followup_window(self):
        events = [event(1, 0, "b"), quote(2, 3, 1), event(3, 4, "b"), event(4, 6),
                  quote(5, 570, 1), event(6, 590, "c"), event(7, 600),
                  coverage(), coverage(101, 10, 5, "gap")]
        _, refs, counts = capture(events)
        self.assertEqual([r["followupWindowCovered"] for r in refs], [False, False])
        self.assertEqual([x["recordId"] for x in refs[1]["interleavedObserved"]], ["r6"])
        self.assertEqual(counts["resumedAfterOthers"], 1)

    def test_files_are_separate_and_preview_never_opens_references(self):
        with tempfile.TemporaryDirectory() as temp, patch("socket.socket", side_effect=AssertionError("network")):
            root = Path(temp)
            source, conf, dataset = root / "events", root / "config", root / "out"
            source.write_bytes(encoded(event(1, 3, "b")) + encoded(quote(2, 3, 1, text="held-out")))
            conf.write_bytes(encoded(config()))
            result = quoted_replies(source, conf, dataset)
            self.assertEqual(result["stage"], "quoted_replies")
            self.assertEqual(result["counts"]["samples"], 1)
            self.assertEqual(result["network_requests"], 0)
            ref_path = dataset / "references.jsonl"
            self.assertEqual(read_rows(ref_path)[0]["text"], "held-out")
            with self.assertRaisesRegex(ValueError, "participation probabilities"):
                evaluate(dataset, root / "invalid-evaluation")
            ref_path.unlink()
            preview(dataset, root / "preview")
            requests = (root / "preview" / "requests.jsonl").read_text(encoding="utf-8")
            self.assertNotIn("held-out", requests)
            self.assertEqual(json.loads(requests)["speaker"], "a")
            self.assertEqual(json.loads((root / "preview" / "manifest.json").read_text())["input_stage"],
                             "quoted_replies")
            with self.assertRaises(FileExistsError):
                quoted_replies(source, conf, dataset)


if __name__ == "__main__":
    unittest.main()
