import type { FormEvent } from 'react';
import { FileArchive, FolderPlus, Loader2, Pencil, Shield } from 'lucide-react';
import type { FileEntry } from '../../types';
import { formatPermBits, type PermBits } from '../../utils';
import Modal from '../Modal';
import SpringCheck from '../fx/SpringCheck';

interface FilesModalsProps {
  currentPath: string;
  selectedCount: number;
  compressOpen: boolean;
  compressName: string;
  compressBusy: boolean;
  onCompressNameChange: (value: string) => void;
  onCloseCompress: () => void;
  onSubmitCompress: (e: FormEvent) => void;
  mkdirOpen: boolean;
  mkdirName: string;
  mkdirBusy: boolean;
  onMkdirNameChange: (value: string) => void;
  onCloseMkdir: () => void;
  onSubmitMkdir: (e: FormEvent) => void;
  renameTarget: FileEntry | null;
  renameName: string;
  renameBusy: boolean;
  onRenameNameChange: (value: string) => void;
  onCloseRename: () => void;
  onSubmitRename: (e: FormEvent) => void;
  chmodTarget: FileEntry | null;
  chmodOctal: string;
  chmodBits: PermBits | null;
  chmodBusy: boolean;
  onChmodOctalChange: (value: string) => void;
  onToggleChmodBit: (role: keyof PermBits, bit: 'r' | 'w' | 'x') => void;
  onCloseChmod: () => void;
  onSubmitChmod: (e: FormEvent) => void;
}

export default function FilesModals({
  currentPath,
  selectedCount,
  compressOpen,
  compressName,
  compressBusy,
  onCompressNameChange,
  onCloseCompress,
  onSubmitCompress,
  mkdirOpen,
  mkdirName,
  mkdirBusy,
  onMkdirNameChange,
  onCloseMkdir,
  onSubmitMkdir,
  renameTarget,
  renameName,
  renameBusy,
  onRenameNameChange,
  onCloseRename,
  onSubmitRename,
  chmodTarget,
  chmodOctal,
  chmodBits,
  chmodBusy,
  onChmodOctalChange,
  onToggleChmodBit,
  onCloseChmod,
  onSubmitChmod,
}: FilesModalsProps) {
  return (
    <>
      <Modal
        open={compressOpen}
        title="打包备份到当前目录"
        subtitle={`将所选 ${selectedCount} 项打包保存在 ${currentPath}`}
        icon={<FileArchive className="h-4 w-4" />}
        iconBgClass="bg-warning-soft text-warning-fg border border-warning-border"
        maxWidthClass="max-w-md"
        closeLabel="关闭打包备份弹窗"
        closeDisabled={compressBusy}
        onClose={() => !compressBusy && onCloseCompress()}
      >
        <form onSubmit={onSubmitCompress} className="flex min-h-0 flex-1 flex-col">
          <div className="space-y-2 p-5">
            <label htmlFor="dv-compress-input" className="block text-xs font-semibold text-fg-2">
              备份包文件名 (.tar.gz)
            </label>
            <input
              id="dv-compress-input"
              type="text"
              autoFocus
              value={compressName}
              onChange={(e) => onCompressNameChange(e.target.value)}
              placeholder="例如：dist-backup.tar.gz"
              className="dv-input font-mono-code h-9 w-full px-3"
            />
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
            <button
              type="button"
              disabled={compressBusy}
              onClick={onCloseCompress}
              className="dv-btn-secondary"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={!compressName.trim() || compressBusy}
              className="dv-btn-primary"
            >
              {compressBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              开始打包
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={mkdirOpen}
        title="新建文件夹"
        subtitle={`创建位置：${currentPath}`}
        icon={<FolderPlus className="h-4 w-4" />}
        maxWidthClass="max-w-md"
        closeLabel="关闭新建文件夹弹窗"
        closeDisabled={mkdirBusy}
        onClose={() => !mkdirBusy && onCloseMkdir()}
      >
        <form onSubmit={onSubmitMkdir} className="flex min-h-0 flex-1 flex-col">
          <div className="space-y-2 p-5">
            <label htmlFor="dv-mkdir-input" className="block text-xs font-semibold text-fg-2">
              文件夹名称
            </label>
            <input
              id="dv-mkdir-input"
              type="text"
              autoFocus
              value={mkdirName}
              onChange={(e) => onMkdirNameChange(e.target.value)}
              placeholder="例如：backups"
              className="dv-input font-mono-code h-9 w-full px-3"
            />
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
            <button type="button" disabled={mkdirBusy} onClick={onCloseMkdir} className="dv-btn-secondary">
              取消
            </button>
            <button type="submit" disabled={!mkdirName.trim() || mkdirBusy} className="dv-btn-primary">
              {mkdirBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              创建
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={renameTarget !== null}
        title="重命名"
        subtitle={renameTarget?.path}
        icon={<Pencil className="h-4 w-4" />}
        maxWidthClass="max-w-md"
        closeLabel="关闭重命名弹窗"
        closeDisabled={renameBusy}
        onClose={() => !renameBusy && onCloseRename()}
      >
        <form onSubmit={onSubmitRename} className="flex min-h-0 flex-1 flex-col">
          <div className="space-y-2 p-5">
            <label htmlFor="dv-rename-input" className="block text-xs font-semibold text-fg-2">
              新名称
            </label>
            <input
              id="dv-rename-input"
              type="text"
              autoFocus
              value={renameName}
              onChange={(e) => onRenameNameChange(e.target.value)}
              className="dv-input font-mono-code h-9 w-full px-3"
            />
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
            <button type="button" disabled={renameBusy} onClick={onCloseRename} className="dv-btn-secondary">
              取消
            </button>
            <button type="submit" disabled={!renameName.trim() || renameBusy} className="dv-btn-primary">
              {renameBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              保存名称
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={chmodTarget !== null}
        title="修改文件权限 (chmod)"
        subtitle={chmodTarget?.path}
        icon={<Shield className="h-4 w-4" />}
        maxWidthClass="max-w-md"
        closeLabel="关闭修改权限弹窗"
        closeDisabled={chmodBusy}
        onClose={() => !chmodBusy && onCloseChmod()}
      >
        <form onSubmit={onSubmitChmod} className="flex min-h-0 flex-1 flex-col">
          <div className="space-y-4 p-5 text-xs">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <label htmlFor="dv-chmod-octal" className="font-semibold text-fg-2">
                  八进制权限
                </label>
                <input
                  id="dv-chmod-octal"
                  type="text"
                  maxLength={4}
                  autoFocus
                  value={chmodOctal}
                  onChange={(e) => onChmodOctalChange(e.target.value.replace(/[^0-7]/g, '').slice(0, 4))}
                  className="dv-input font-mono-code h-8 w-20 text-center text-sm font-semibold tracking-wider"
                />
              </div>
              <span
                className={`font-mono-code rounded-sm border px-2.5 py-1 text-xs font-semibold ${
                  chmodBits
                    ? 'border-accent-border bg-accent-soft text-accent-fg'
                    : 'border-danger-border bg-danger-soft text-danger-fg'
                }`}
              >
                {chmodBits ? formatPermBits(chmodBits).rwx : '无效权限'}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-fg-3">常用预设：</span>
              {[
                { mode: '644', desc: '普通文件' },
                { mode: '755', desc: '脚本 / 目录' },
                { mode: '600', desc: '私有密钥' },
                { mode: '700', desc: '私有目录' },
              ].map((p) => (
                <button
                  key={p.mode}
                  type="button"
                  onClick={() => onChmodOctalChange(p.mode)}
                  className={`font-mono-code h-6 rounded-sm border px-2 text-xs transition ${
                    chmodBits && formatPermBits(chmodBits).octal === p.mode
                      ? 'border-accent bg-accent-soft font-semibold text-accent-fg'
                      : 'border-line bg-surface text-fg-2 hover:border-accent-border'
                  }`}
                >
                  {p.mode} · {p.desc}
                </button>
              ))}
            </div>

            <div className="overflow-hidden rounded-md border border-line">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-line bg-surface-2 text-xs text-fg-3">
                  <tr>
                    <th className="px-3 py-2 font-semibold">角色</th>
                    <th className="px-3 py-2 text-center font-semibold">读取 (r · 4)</th>
                    <th className="px-3 py-2 text-center font-semibold">写入 (w · 2)</th>
                    <th className="px-3 py-2 text-center font-semibold">执行 (x · 1)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line bg-surface">
                  {([
                    ['owner', '属主 (Owner)'],
                    ['group', '用户组 (Group)'],
                    ['other', '其他 (Other)'],
                  ] as const).map(([role, label]) => (
                    <tr key={role}>
                      <td className="px-3 py-2 font-medium text-fg-2">{label}</td>
                      {(['r', 'w', 'x'] as const).map((bit) => (
                        <td key={bit} className="px-3 py-2 text-center">
                          <SpringCheck
                            ariaLabel={`${label} ${bit}`}
                            checked={chmodBits ? chmodBits[role][bit] : false}
                            disabled={chmodBusy}
                            onChange={() => onToggleChmodBit(role, bit)}
                          />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
            <button type="button" disabled={chmodBusy} onClick={onCloseChmod} className="dv-btn-secondary">
              取消
            </button>
            <button type="submit" disabled={!chmodBits || chmodBusy} className="dv-btn-primary">
              {chmodBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              应用权限
            </button>
          </div>
        </form>
      </Modal>
    </>
  );
}
