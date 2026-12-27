import type { AccessRequest } from "./access-host.ts";

export type PendingDevice = {
  operationId: string;
  role: "owner" | "member";
  accountId?: string;
  expiresAtMs: number;
};

/** The Gateway returns only a request that this person may decide, and none once it has expired. */
export async function readPendingDevice(request: AccessRequest): Promise<PendingDevice | null> {
  try {
    const { pending } = await request<{ pending: PendingDevice | null }>(
      "openclawId.enrollment.pending",
      {},
    );
    return pending;
  } catch {
    return null;
  }
}
