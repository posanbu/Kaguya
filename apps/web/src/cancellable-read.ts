/** 为单次读取创建取消信号，并只接收当前读取的结果。 */
export function startCancellableRead<T>(
  load: (signal: AbortSignal) => Promise<T>,
  onData: (data: T) => void,
  onError: (error: unknown) => void,
): () => void {
  const controller = new AbortController();
  void load(controller.signal).then(
    (data) => {
      if (!controller.signal.aborted) onData(data);
    },
    (error) => {
      if (!controller.signal.aborted) onError(error);
    },
  );
  return () => controller.abort();
}
