import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Layers, Loader2 } from 'lucide-react';
import { api } from '../api';
import type { NotifyFn } from '../types';
import { errorMessage } from '../utils';
import InlineAlert from './InlineAlert';
import Modal from './Modal';

interface Props {
  open: boolean;
  serverId: string;
  isLocal: boolean;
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

export default function DeployStackModal({
  open,
  serverId,
  isLocal,
  onClose,
  onDeployed,
  onNotify,
}: Props) {
  const [stackName, setStackName] = useState('');
  const [workingDir, setWorkingDir] = useState('');
  const [yaml, setYaml] = useState(STARTER_YAML);
  const [deploying, setDeploying] = useState(false);
  const [deployErr, setDeployErr] = useState('');
  const [deployOut, setDeployOut] = useState('');
  const activeServerRef = useRef(serverId);
  const serverSeqRef = useRef(0);

  useEffect(() => {
    activeServerRef.current = serverId;
    serverSeqRef.current++;
    setDeploying(false);
  }, [serverId]);

  useEffect(() => {
    if (!open) return;
    setStackName('');
    setWorkingDir('');
    setYaml(STARTER_YAML);
    setDeployErr('');
    setDeployOut('');
  }, [open, serverId]);

  const handleDeploy = async (e: FormEvent) => {
    e.preventDefault();
    if (deploying) return;
    const name = stackName.trim();
    const yamlText = yaml.trim();
    if (!name) {
      setDeployErr('请填写项目名称');
      return;
    }
    if (!yamlText) {
      setDeployErr('请填写 docker-compose.yml 内容');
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
      });
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      setDeployOut(res.output || '部署成功');
      onNotify(true, `编排项目「${name}」部署完成`);
      onDeployed();
    } catch (err) {
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      setDeployErr(errorMessage(err));
    } finally {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) setDeploying(false);
    }
  };

  return (
    <Modal
      open={open}
      title="部署 Compose 编排项目"
      subtitle="写入 docker-compose.yml 并执行 docker compose up -d"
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
            <label htmlFor="stack-name" className="mb-1 block text-xs font-semibold text-slate-700">
              项目名称 *
            </label>
            <input
              id="stack-name"
              type="text"
              required
              placeholder="my-app"
              value={stackName}
              onChange={(e) => setStackName(e.target.value)}
              className="dv-input font-mono-code h-9 w-full px-3"
            />
          </div>
          <div>
            <label htmlFor="stack-dir" className="mb-1 block text-xs font-semibold text-slate-700">
              存放目录（可选）
            </label>
            <input
              id="stack-dir"
              type="text"
              placeholder={isLocal ? '默认 stacks/项目名' : '默认 /opt/devdeck/stacks/项目名'}
              value={workingDir}
              onChange={(e) => setWorkingDir(e.target.value)}
              className="dv-input font-mono-code h-9 w-full px-3"
            />
          </div>
        </div>

        <div>
          <label htmlFor="stack-yaml" className="mb-1 block text-xs font-semibold text-slate-700">
            docker-compose.yml *
          </label>
          <textarea
            id="stack-yaml"
            rows={9}
            required
            value={yaml}
            onChange={(e) => setYaml(e.target.value)}
            spellCheck={false}
            className="font-mono-code max-h-[42vh] min-h-[180px] w-full resize-y rounded-[6px] border border-[#D4E2F4] bg-[#F4F8FF] px-3.5 py-3 text-xs leading-relaxed text-slate-900 focus:border-[#2563EB] focus:bg-white focus:outline-none focus:shadow-[0_0_0_2px_rgba(37,99,235,0.16)]"
          />
        </div>

        {deployErr && <InlineAlert message={deployErr} preWrap />}
        {deployOut && (
          <pre className="font-mono-code max-h-36 overflow-auto rounded-[8px] border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900">
            {deployOut}
          </pre>
        )}
        </div>

        <div className="flex shrink-0 justify-end gap-2 border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
          <button type="button" disabled={deploying} onClick={onClose} className="dv-btn-secondary">
            关闭
          </button>
          <button type="submit" disabled={deploying} className="dv-btn-primary">
            {deploying && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            部署并启动
          </button>
        </div>
      </form>
    </Modal>
  );
}
