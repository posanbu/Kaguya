/** 验证 Memory、模块设置和模块模板的认证与响应契约。 */
import { afterEach, expect, it, vi } from "vitest";
import { GATEWAY_UNAUTHORIZED_EVENT } from "./api.js";
import { readMemoryGraph } from "./memory-graph-api.js";
import { requestModuleSettings } from "./module-settings-api.js";
import { requestModuleTemplates } from "./module-templates-api.js";

afterEach(() => vi.unstubAllGlobals());

const readers = {
  memory: (signal?: AbortSignal) =>
    readMemoryGraph("token", { limit: 12 }, signal),
  settings: (signal?: AbortSignal) =>
    requestModuleSettings("token", "module", undefined, signal),
  templates: (signal?: AbortSignal) =>
    requestModuleTemplates("token", "module", undefined, signal),
};

it.each(Object.entries(readers))(
  "%s ignores a 401 that arrives after cancellation",
  async (_name, read) => {
    const dispatchEvent = vi.fn();
    const controller = new AbortController();
    const response = Response.json({}, { status: 401 });
    const json = vi.spyOn(response, "json");
    vi.stubGlobal("window", { dispatchEvent });
    const fetch = vi.fn(async () => {
      controller.abort();
      return response;
    });
    vi.stubGlobal("fetch", fetch);

    await expect(read(controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ signal: controller.signal }),
    );
    expect(dispatchEvent).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
  },
);

it.each(Object.entries(readers))(
  "%s notifies the workbench for a current 401",
  async (_name, read) => {
    const dispatchEvent = vi.fn();
    const response = new Response("invalid JSON", { status: 401 });
    vi.stubGlobal("window", { dispatchEvent });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response),
    );

    await expect(read()).rejects.toBeInstanceOf(SyntaxError);
    expect(dispatchEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: GATEWAY_UNAUTHORIZED_EVENT }),
    );
  },
);

it("retains module field errors on a conflict", async () => {
  const fields = [{ path: "timeoutMs", message: "超出范围" }];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ error: { fields } }, { status: 409 })),
  );

  await expect(readers.settings()).rejects.toMatchObject({
    message: "配置已被其他操作修改。请保留当前输入并重新读取，再重新编辑。",
    fields,
  });
});

it("sends only the revision when restoring a template and keeps the conflict message", async () => {
  const fetch = vi.fn(async () =>
    Response.json({ error: { code: "templates_changed" } }, { status: 409 }),
  );
  vi.stubGlobal("fetch", fetch);

  await expect(
    requestModuleTemplates("token", "module/id", {
      templateId: "template/id",
      revision: "expected",
      content: "unsaved",
      restore: true,
    }),
  ).rejects.toThrow(
    "模板组已被其他操作修改。当前输入已保留，请重新读取后再编辑。",
  );
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "/api/v1/modules/module%2Fid/templates/template%2Fid",
    {
      method: "DELETE",
      body: JSON.stringify({ revision: "expected" }),
      headers: {
        Authorization: "Bearer token",
        "Content-Type": "application/json",
      },
    },
  );
});
