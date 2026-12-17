/**
 * 同步验证 `contentPreview` 的日志安全边界：先完整脱敏再按 Unicode 码点截断、保留原文字数统计并清理控制字符。
 * 纯内存测试，无数据库或模型 I/O。
 */
import { describe, expect, it } from "vitest";

import { contentPreview } from "./kinds/shared.js";

describe("contentPreview safety boundaries", () => {
  it.each([
    ["token=secret-value", "token=[REDACTED]"],
    ["Bearer bearer-secret-value", "Bearer [REDACTED]"],
    ["Authorization: Bearer private-bearer-probe", "Authorization=[REDACTED]"],
    ["authorization=Basic cHJpdmF0ZS1wcm9iZQ==", "authorization=[REDACTED]"],
    ["sk-private-secret-value", "[REDACTED]"],
    ["postgres://user:pass@host/db", "[REDACTED]"],
  ])(
    "redacts the complete %s before creating its preview",
    (text, expected) => {
      expect(contentPreview(text)).toEqual({
        contentPreview: expected,
        contentLength: Array.from(text).length,
        contentTruncated: false,
      });
    },
  );

  it("redacts a private material block whose closing marker is beyond the preview", () => {
    const text = `记忆内容\n-----BEGIN PRIVATE KEY-----\n${"private-material-probe".repeat(20)}\n-----END PRIVATE KEY-----\n结束`;
    const preview = contentPreview(text);
    expect(preview).toEqual({
      contentPreview: "记忆内容\n[REDACTED PRIVATE MATERIAL]\n结束…",
      contentLength: Array.from(text).length,
      contentTruncated: true,
    });
    expect(preview.contentPreview).not.toContain("private-material-probe");
  });

  it("does not reveal a token prefix split by the 168-code-point boundary", () => {
    const text = `${"安".repeat(163)} sk-private-secret-value`;
    const preview = contentPreview(text);
    expect(preview.contentPreview).toBe(`${"安".repeat(163)} [RED…`);
    expect(preview.contentPreview).not.toContain("sk-");
    expect(preview.contentLength).toBe(Array.from(text).length);
    expect(preview.contentTruncated).toBe(true);
  });

  it("marks truncation when redaction placeholders expand a short original", () => {
    const text = `${"明".repeat(156)} token=x`;
    const preview = contentPreview(text);
    expect(preview.contentLength).toBe(164);
    expect(preview.contentTruncated).toBe(true);
    expect(Array.from(preview.contentPreview)).toHaveLength(169);
    expect(preview.contentPreview).not.toContain("token=x");
  });

  it("counts Unicode code points and preserves a complete emoji at the boundary", () => {
    expect(contentPreview(`${"字".repeat(167)}😀尾`)).toEqual({
      contentPreview: `${"字".repeat(167)}😀…`,
      contentLength: 169,
      contentTruncated: true,
    });
    expect(contentPreview(`${"字".repeat(167)}😀`)).toEqual({
      contentPreview: `${"字".repeat(167)}😀`,
      contentLength: 168,
      contentTruncated: false,
    });
  });

  it("preserves line structure while escaping terminal control bytes", () => {
    expect(contentPreview("第一行\n第二行\t\u0000\u001b[31m")).toEqual({
      contentPreview: "第一行\n第二行\t\\u0000\\u001b[31m",
      contentLength: 14,
      contentTruncated: false,
    });
  });
});
