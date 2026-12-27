/** 管理路由统一封装数据及公开错误，并禁止缓存响应。 */
import type { FastifyReply } from "fastify";

export function managementResponse<
  PublicError extends { status: number; code: string },
>(
  management: object | undefined,
  errorType: new (status: number, code: string) => PublicError,
  options: {
    unavailable: string;
    failed: string;
    message: string;
    fields?: (error: PublicError) => unknown;
  },
) {
  return async (operation: () => unknown, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try {
      if (!management) throw new errorType(503, options.unavailable);
      return { data: await operation() };
    } catch (error) {
      const safe =
        error instanceof errorType ? error : new errorType(503, options.failed);
      return reply.code(safe.status).send({
        error: {
          code: safe.code,
          message: options.message,
          fields: options.fields?.(safe),
        },
      });
    }
  };
}
