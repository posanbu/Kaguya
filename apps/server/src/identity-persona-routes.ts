import type { FastifyInstance, onRequestHookHandler } from "fastify";
import { ModuleTemplateError } from "./module-template-management.js";
import type { IdentityPersonaManagement } from "./identity-persona-management.js";

const identityResourcePaths = {
  name: "/api/v1/identity/name-template",
  aliases: "/api/v1/identity/aliases-template",
  persona: "/api/v1/identity/persona-template",
} as const;

import { managementResponse } from "./management-response.js";

export function registerIdentityPersonaRoutes(
  app: FastifyInstance,
  auth: onRequestHookHandler,
  management?: IdentityPersonaManagement,
) {
  const handle = managementResponse(management, ModuleTemplateError, {
    unavailable: "template_management_unavailable",
    failed: "template_operation_failed",
    message: "身份模板操作未完成，请重新读取后再试。",
  });
  for (const [kind, url] of Object.entries(identityResourcePaths) as Array<
    [keyof typeof identityResourcePaths, string]
  >) {
    app.get(url, { onRequest: auth }, (_request, reply) =>
      handle(() => management!.get(kind), reply),
    );
    for (const method of ["PUT", "DELETE"] as const)
      app.route({
        method,
        url,
        onRequest: auth,
        handler: (request, reply) =>
          handle(
            () => management!.change(request.body, method === "DELETE", kind),
            reply,
          ),
      });
  }
}
