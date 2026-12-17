/** 读取功能状态并用当前 revision 提交开关变更。 */
import { useEffect, useState } from "react";
import {
  FEATURE_CHANGED_EVENT,
  getFeatures,
  putFeature,
  type FeatureId,
  type FeatureView,
} from "./feature-api.js";
import { useRead } from "./use-read.js";

export function useFeatureSwitch(
  token: string,
  options: { readError?: string; onChanged?: () => void },
) {
  const read = useRead(token, getFeatures);
  const { retry } = read;
  const [view, setView] = useState<FeatureView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { readError, onChanged } = options;
  useEffect(() => {
    if (read.data || !readError) setView(read.data);
    if (read.error && readError) setError(readError);
  }, [read.data, read.error, readError]);
  useEffect(() => {
    window.addEventListener(FEATURE_CHANGED_EVENT, retry);
    return () => window.removeEventListener(FEATURE_CHANGED_EVENT, retry);
  }, [retry]);

  async function change(id: FeatureId, enabled: boolean) {
    if (!view || busy) return;
    setBusy(true);
    setError("");
    try {
      setView(await putFeature(token, id, enabled, view.revision));
      onChanged?.();
      window.dispatchEvent(new Event(FEATURE_CHANGED_EVENT));
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : readError
            ? "切换失败。"
            : "切换失败",
      );
      if (readError) {
        // 保留模块编辑区的写入错误，读取用于更新下一次提交的 revision。
        void getFeatures(token).then(setView, () => undefined);
      } else {
        retry();
      }
    } finally {
      setBusy(false);
    }
  }

  return {
    read,
    busy,
    error,
    change,
    feature: (id: FeatureId) => view?.features.find((item) => item.id === id),
  };
}
