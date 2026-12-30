import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Layers, Loader2 } from 'lucide-react';
import { api } from '../api';
import type { NotifyFn, StackSummary } from '../types';
import { errorMessage } from '../utils';
import InlineAlert from './InlineAlert';
import Modal from './Modal';
import ToggleSwitch from './ToggleSwitch';
import LatticeLoader from './fx/LatticeLoader';

interface Props {
  open: boolean;
  serverId: string;
  isLocal: boolean;
  editingStack?: StackSummary | null;
  onClose: () => void;
  onDeployed: () => void;
  onNotify: NotifyFn;
}

const STARTER_YAML = `services:
  web:
    image: nginx:alpine
    restart: unless-stopped
    ports:
      - "8088:80"
`;

function extractBaseConfigName(raw?: string): string {
  if (!raw) return '';
  const first = raw.split(',')[0]?.trim() ?? '';
  if (!first) return '';
  const norm = first.replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export default function DeployStackModal({
  open,
  serverId,
  isLocal,
  editingStack = null,
  onClose,
  onDeployed,
  onNotify,
}: Props) {
  const [stackName, setStackName] = useState('');
  const [workingDir, setWorkingDir] = useState('');
  const [configFile, setConfigFile] = useState('');
  const [pullImages, setPullImages] = useState(false);
  const [yaml, setYaml] = useState(STARTER_YAML);
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [loadWarn, setLoadWarn] = useState('');
  const [deploying, setDeploying] = useState(false);
  const [deployErr, setDeployErr] = useState('');
  const [deployOut, setDeployOut] = useState('');
  const activeServerRef = useRef(serverId);
  const serverSeqRef = useRef(0);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    activeServerRef.current = serverId;
    serverSeqRef.current++;
    loadSeqRef.current++;
    setDeploying(false);
    setLoadingConfig(false);
  }, [serverId]);

  useEffect(() => {
    if (!open) {
      loadSeqRef.current++;
      setLoadingConfig(false);
      setYaml('');
      setDeployOut('');
      setDeployErr('');
      setLoadWarn('');
      return;
    }
    setDeployErr('');
    setDeployOut('');
    setLoadWarn('');
    setPullImages(false);

    if (!editingStack) {
      setStackName('');
      setWorkingDir('');
      setConfigFile('');
      setYaml(STARTER_YAML);
      setLoadingConfig(false);
      return;
    }

    const targetServer = serverId;
    const seq = ++loadSeqRef.current;
    setStackName(editingStack.name);
    setWorkingDir(editingStack.workingDir || '');
    setConfigFile(extractBaseConfigName(editingStack.configFile) || 'docker-compose.yml');
    setYaml('');
    setLoadingConfig(true);

    void api
      .getStackConfig(targetServer, editingStack.name)
      .then((res) => {
        if (seq !== loadSeqRef.current || activeServerRef.current !== targetServer) return;
        setWorkingDir(res.workingDir || editingStack.workingDir || '');
        setConfigFile(res.configFile || extractBaseConfigName(editingStack.configFile) || 'docker-compose.yml');
        setYaml(res.yaml);
      })
      .catch((err) => {
        if (seq !== loadSeqRef.current || activeServerRef.current !== targetServer) return;
        setLoadWarn(`未能读取原编排文件（${errorMessage(err)}），可直接粘贴新 YAML 覆盖部署。`);
      })
      .finally(() => {
        if (seq === loadSeqRef.current && activeServerRef.current === targetServer) {
          setLoadingConfig(false);
        }
      });
  }, [open, serverId, editingStack]);

  const handleDeploy = async (e: FormEvent) => {
    e.preventDefault();
    if (deploying || loadingConfig) return;
    const name = stackName.trim();
    const yamlText = yaml.trim();
    if (!name) {
      setDeployErr('请填写项目名称');
      return;
    }
    if (!yamlText) {
      setDeployErr('请填写 Compose YAML 内容');
      return;
    }
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    setDeployErr('');
    setDeployOut('');
    setDeploying(true);
    try {
      const res = await api.deployStack(targetServer, {
        name,
        yaml,
        workingDir: workingDir.trim() || undefined,
        configFile: configFile.trim() || undefined,
        pull: pullImages || undefined,
      });
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      setDeployOut(res.output || '部署成功');
      onNotify(
        true,
        editingStack
          ? `编排项目「${name}」已${pullImages ? '拉取镜像并' : ''}更新应用`
          : `编排项目「${name}」部署完成`,
      );
      onDeployed();
    } catch (err) {
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      setDeployErr(errorMessage(err));
    } finally {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) setDeploying(false);
    }
  };

  const isEdit = Boolean(editingStack);
  const busy = deploying || loadingConfig;

  return (
    <Modal
      open={open}
      title={isEdit ? `编辑 / 更新编排 · ${editingStack?.name ?? ''}` : '部署 Compose 编排项目'}
      subtitle={
        isEdit
          ? `写入 ${configFile || 'docker-compose.yml'} 并执行 docker compose up -d --remove-orphans`
          : '写入 docker-compose.yml 并执行 docker compose up -d'
      }
      icon={<Layers className="h-4 w-4" />}
      maxWidthClass="max-w-3xl"
      closeLabel="关闭部署弹窗"
      closeDisabled={deploying}
      onClose={() => {
        if (!deploying) onClose();
      }}
    >
      <form onSubmit={handleDeploy} className="flex min-h-0 flex-1 flex-col text-xs">
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="stack-name" className="mb-1 block text-xs font-semibold text-fg-2">
                项目名称 *
              </label>
              <input
                id="stack-name"
                type="text"
                required
                readOnly={isEdit}
                placeholder="my-app"
                value={stackName}
                onChange={(e) => setStackName(e.target.value)}
                className={`dv-input font-mono-code h-9 w-full px-3 ${isEdit ? 'bg-surface-2 text-fg-3' : ''}`}
              />
            </div>
            <div>
              <label htmlFor="stack-dir" className="mb-1 block text-xs font-semibold text-fg-2">
                存放目录{isEdit ? '' : '（可选）'}
              </label>
              <input
                id="stack-dir"
                type="text"
                readOnly={isEdit && Boolean(workingDir)}
                placeholder={isLocal ? '默认 stacks/项目名' : '默认 /opt/devdeck/stacks/项目名'}
                value={workingDir}
                onChange={(e) => setWorkingDir(e.target.value)}
                className={`dv-input font-mono-code h-9 w-full px-3 ${
                  isEdit && workingDir ? 'bg-surface-2 text-fg-3' : ''
                }`}
              />
            </div>
          </div>

          <div>
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="stack-yaml" className="block text-xs font-semibold text-fg-2">
                {configFile || 'docker-compose.yml'} *
              </label>
              <label className={`inline-flex select-none items-center gap-2 text-xs font-medium text-fg-2 ${busy ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:text-fg'}`}>
                <span>部署前拉取最新镜像（docker compose pull）</span>
                <ToggleSwitch
                  checked={pullImages}
                  disabled={busy}
                  onChange={setPullImages}
                  ariaLabel="部署前拉取最新镜像"
                />
              </label>
            </div>
            {loadingConfig ? (
              <div className="flex h-[220px] items-center justify-center rounded-md border border-line bg-bg text-xs text-fg-3">
                <LatticeLoader label="正在读取宿主机编排配置…" />
              </div>
            ) : (
              <textarea
                id="stack-yaml"
                rows={10}
                required
                value={yaml}
                onChange={(e) => setYaml(e.target.value)}
                spellCheck={false}
                placeholder="services:\n  app:\n    image: ..."
                className="font-mono-code max-h-[44vh] min-h-[200px] w-full resize-y rounded-md border border-line bg-bg px-3.5 py-3 text-xs leading-relaxed text-fg focus:border-accent focus:bg-surface focus:outline-none focus:ring-2 ring-accent-ring"
              />
            )}
          </div>

          {loadWarn && <InlineAlert tone="warning" message={loadWarn} />}
          {deployErr && <InlineAlert message={deployErr} preWrap />}
          {deployOut && (
            <pre className="font-mono-code max-h-36 overflow-auto rounded-md border border-success-border bg-success-soft p-3 text-xs text-success-fg">
              {deployOut}
            </pre>
          )}
        </div>

        <div className="flex shrink-0 justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
          <button type="button" disabled={deploying} onClick={onClose} className="dv-btn-secondary">
            关闭
          </button>
          <button type="submit" disabled={busy} className="dv-btn-primary">
            {deploying && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {isEdit ? (pullImages ? '拉取并更新' : '应用配置更新') : pullImages ? '拉取并部署' : '部署并启动'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
