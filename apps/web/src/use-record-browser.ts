/** 读取记录目录和当前详情，选择失效时回退到本页首条。 */
import {
  inspectionRecordPageSchema,
  inspectionSurfaceEntitySchema,
  type InspectionModule,
} from "@kaguya/schema";
import { useInspection } from "./use-inspection.js";

export function useRecordBrowser(
  token: string,
  module: InspectionModule,
  query: URLSearchParams,
  selected: string | undefined,
  revision: number,
) {
  const base = `modules/${encodeURIComponent(module.definitionId)}/surfaces/${encodeURIComponent(module.inspection!.surface!.id)}`;
  const page = useInspection(
    token,
    `${base}?${query}`,
    inspectionRecordPageSchema,
    revision,
  );
  const active =
    page.data?.items.find((item) => item.entityId === selected)?.entityId ??
    page.data?.items[0]?.entityId;
  const detail = useInspection(
    token,
    active ? `${base}/entities/${encodeURIComponent(active)}` : undefined,
    inspectionSurfaceEntitySchema,
    revision,
  );
  return { page, active, detail };
}
