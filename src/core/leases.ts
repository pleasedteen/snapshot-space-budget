import { isPidAlive } from './fs-util.js';
import type { Lease, LibraryMeta } from './types.js';

/**
 * 移除持有者进程已不存在的租约（强制终止后的崩溃恢复）。
 * 存活进程（包括故意暂停的恢复）的租约一律保留。
 * 返回被回收的租约数。
 */
export function reapDeadLeases(meta: LibraryMeta): number {
  const before = meta.leases.length;
  meta.leases = meta.leases.filter((l: Lease) => isPidAlive(l.pid));
  return before - meta.leases.length;
}

/** 供 `leases` 命令展示的活跃租约视图（附带 PID 存活状态）。 */
export function describeLeases(meta: LibraryMeta): Array<{
  id: string;
  kind: Lease['kind'];
  pid: number;
  pidAlive: boolean;
  createdAt: string;
  blobCount: number;
  saveId?: string;
  reservedBytes?: number;
  versionSeq?: number;
  versionMessage?: string;
}> {
  return meta.leases.map((l) => ({
    id: l.id,
    kind: l.kind,
    pid: l.pid,
    pidAlive: isPidAlive(l.pid),
    createdAt: l.createdAt,
    blobCount: new Set([...l.blobs, ...(l.restore?.files.map((f) => f.hash) ?? [])]).size,
    saveId: l.saveId,
    reservedBytes: l.reservedBytes,
    versionSeq: l.restore?.seq,
    versionMessage: l.restore?.message,
  }));
}
