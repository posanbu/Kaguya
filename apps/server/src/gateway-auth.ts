/**
 * 功能概述：统一封装当前进程 Gateway Bearer token 的授权检查。
 * 主要职责：为 management 和 messages 两个权限范围校验同一个启动期 token。
 * 代码库关系：`server.ts` 创建认证器并传给 `app.ts`；本模块不读取环境或磁盘凭据。
 * 输入输出与副作用：只进行常量时间的内存比较，无文件或网络 I/O。
 */
import { timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";

export type GatewayScope = "management" | "messages";

export interface GatewayAuthenticator {
  authorize(token: string, scope: GatewayScope): Promise<boolean>;
}

export function createGatewayAuthenticator(
  expectedToken: string,
): GatewayAuthenticator {
  return {
    async authorize(token) {
      return safeEqual(token, expectedToken);
    },
  };
}

export function matchBearerToken(
  header: string | undefined,
): string | undefined {
  return /^Bearer[ \t]+(.+)$/i.exec(header ?? "")?.[1];
}

export function requireSimpleManagementToken(
  auth: GatewayAuthenticator,
  { noStore }: { noStore: boolean },
) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (noStore) reply.header("Cache-Control", "no-store");
    const token = matchBearerToken(request.headers.authorization) ?? "";
    if (!(await auth.authorize(token, "management")))
      return reply.code(401).send({ error: "unauthorized" });
  };
}

export function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return (
    leftBuffer.length === rightBuffer.length &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
}
