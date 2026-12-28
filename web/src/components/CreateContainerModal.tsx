import { useEffect, useRef, useState, type FormEvent } from 'react';
import { m } from 'motion/react';
import { Container, Loader2 } from 'lucide-react';
import { api } from '../api';
import type { NetworkSummary } from '../types';
import { errorMessage } from '../utils';
import InlineAlert from './InlineAlert';
import Modal from './Modal';
import Select from './Select';
import ToggleSwitch from './ToggleSwitch';
import Stepper, { type StepItem } from './fx/Stepper';
import { useFxLevel } from './fx/useFxLevel';

const CREATE_STEPS: readonly StepItem[] = [
  { id: 'base', label: '基础镜像' },
  { id: 'storage', label: '端口与存储' },
  { id: 'policy', label: '环境变量与策略' },
];

interface Props {
  open: boolean;
  serverId: string;
  onClose: () => void;
  onCreated: (cid: string, targetServerId: string) => void;
}

const parseLines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

export default function CreateContainerModal({ open, serverId, onClose, onCreated }: Props) {
  const { enabled: fxEnabled, reducedMotion } = useFxLevel();
  const animateSteps = fxEnabled && !reducedMotion;
  const [name, setName] = useState('');
  const [image, setImage] = useState('');
  const [portsText, setPortsText] = useState('');
  const [volumesText, setVolumesText] = useState('');
  const [envText, setEnvText] = useState('');
  const [network, setNetwork] = useState('');
  const [restartPolicy, setRestartPolicy] = useState('unless-stopped');
  const [pullAlways, setPullAlways] = useState(false);
  const [autoStart, setAutoStart] = useState(true);
  const [networks, setNetworks] = useState<NetworkSummary[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [step, setStep] = useState(0);
  const [direction, setDirection] = useState<1 | -1>(1);
  const mountedRef = useRef(true);
  const activeServerRef = useRef(serverId);
  const serverSeqRef = useRef(0);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const focusImagePendingRef = useRef(false);

  const goToStep = (next: number) => {
    const clamped = Math.max(0, Math.min(CREATE_STEPS.length - 1, next));
    if (clamped === step) return;
    setDirection(clamped > step ? 1 : -1);
    setStep(clamped);
  };

  useEffect(() => {
    if (step === 0 && focusImagePendingRef.current) {
      focusImagePendingRef.current = false;
      requestAnimationFrame(() => imageInputRef.current?.focus());
    }
  }, [step, error]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeServerRef.current = serverId;
    serverSeqRef.current++;
    setSubmitting(false);
  }, [serverId]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setName('');
    setImage('');
    setPortsText('');
    setVolumesText('');
    setEnvText('');
    setNetwork('');
    setRestartPolicy('unless-stopped');
    setPullAlways(false);
    setAutoStart(true);
    setError('');
    setStep(0);
    api
      .listNetworks(serverId)
      .then((list) => {
        if (!cancelled) setNetworks(list);
      })
      .catch(() => {
        if (!cancelled) setNetworks([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open, serverId]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const trimmedImage = image.trim();
    if (!trimmedImage) {
      setError('请填写镜像名称');
      if (step !== 0) {
        focusImagePendingRef.current = true;
        goToStep(0);
      } else {
        imageInputRef.current?.focus();
      }
      return;
    }
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    setError('');
    setSubmitting(true);
    try {
      const res = await api.createContainer(targetServer, {
        name: name.trim(),
        image: trimmedImage,
        ports: parseLines(portsText),
        volumes: parseLines(volumesText),
        env: parseLines(envText),
        network: network || undefined,
        restartPolicy,
        pullAlways,
        autoStart,
      });
      if (!mountedRef.current || activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      onCreated(res.id, targetServer);
      onClose();
    } catch (err) {
      if (mountedRef.current && activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) {
        setError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current && activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) {
        setSubmitting(false);
      }
    }
  };

  return (
    <Modal
      open={open}
      title="新建容器"
      subtitle="本地缺少镜像时会自动拉取后再创建启动"
      icon={<Container className="h-4 w-4" />}
      maxWidthClass="max-w-2xl"
      closeLabel="关闭新建容器弹窗"
      closeDisabled={submitting}
      onClose={() => {
        if (!submitting) onClose();
      }}
    >
      <form onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-1 flex-col text-xs">
        <div className="shrink-0 border-b border-line bg-surface-2/60 px-6 py-3">
          <Stepper steps={CREATE_STEPS} activeIndex={step} onSelect={goToStep} />
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden p-5">
        <m.div
          key={step}
          initial={animateSteps ? { opacity: 0, x: direction * 12 } : false}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: animateSteps ? 0.16 : 0, ease: [0.22, 1, 0.36, 1] }}
          className="space-y-3"
        >
        {step === 0 && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="ctr-name" className="mb-1 block text-xs font-semibold text-fg-2">容器名称（可选）</label>
            <input
              id="ctr-name"
              type="text"
              placeholder="my-nginx"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="dv-input font-mono-code h-9 w-full px-3"
            />
          </div>

          <div>
            <label htmlFor="ctr-image" className="mb-1 block text-xs font-semibold text-fg-2">镜像 *</label>
            <input
              ref={imageInputRef}
              id="ctr-image"
              type="text"
              placeholder="nginx:alpine"
              value={image}
              onChange={(e) => {
                setImage(e.target.value);
                if (error && e.target.value.trim()) setError('');
              }}
              className="dv-input font-mono-code h-9 w-full px-3"
            />
          </div>

          <div>
            <label htmlFor="ctr-restart" className="mb-1 block text-xs font-semibold text-fg-2">重启策略</label>
            <Select
              id="ctr-restart"
              size="md"
              fullWidth
              value={restartPolicy}
              onChange={setRestartPolicy}
              options={[
                { value: 'unless-stopped', label: '除非手动停止（推荐）' },
                { value: 'always', label: '总是自动重启' },
                { value: 'on-failure', label: '异常退出时重启' },
                { value: 'no', label: '不自动重启' },
              ]}
            />
          </div>

          <div>
            <label htmlFor="ctr-network" className="mb-1 block text-xs font-semibold text-fg-2">加入网络</label>
            <Select
              id="ctr-network"
              size="md"
              fullWidth
              value={network}
              onChange={setNetwork}
              options={[
                { value: '', label: '默认网络' },
                ...networks.map((n) => ({ value: n.name, label: `${n.name} (${n.driver})` })),
              ]}
            />
          </div>
        </div>
        )}

        {step === 1 && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="ctr-ports" className="mb-1 block text-xs font-semibold text-fg-2">
              端口映射（每行一条）
            </label>
            <textarea
              id="ctr-ports"
              rows={4}
              placeholder={'8080:80/tcp\n8443:443'}
              value={portsText}
              onChange={(e) => setPortsText(e.target.value)}
              className="dv-input font-mono-code h-auto w-full resize-y px-3 py-2 text-xs"
            />
          </div>

          <div>
            <label htmlFor="ctr-volumes" className="mb-1 block text-xs font-semibold text-fg-2">
              挂载卷（每行一条）
            </label>
            <textarea
              id="ctr-volumes"
              rows={4}
              placeholder={'/data/nginx:/usr/share/nginx/html:ro\nmyvol:/var/lib/data'}
              value={volumesText}
              onChange={(e) => setVolumesText(e.target.value)}
              className="dv-input font-mono-code h-auto w-full resize-y px-3 py-2 text-xs"
            />
          </div>
        </div>
        )}

        {step === 2 && (
        <>
        <div>
          <label htmlFor="ctr-env" className="mb-1 block text-xs font-semibold text-fg-2">
            环境变量（每行 KEY=VALUE）
          </label>
          <textarea
            id="ctr-env"
            rows={4}
            placeholder={'TZ=Asia/Shanghai\nAPP_ENV=prod'}
            value={envText}
            onChange={(e) => setEnvText(e.target.value)}
            className="dv-input font-mono-code h-auto w-full resize-y px-3 py-2 text-xs"
          />
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="flex cursor-pointer items-center justify-between gap-2 rounded-md border border-line bg-surface px-3 py-2">
            <span className="text-xs font-medium text-fg-2">创建后立即启动</span>
            <ToggleSwitch
              checked={autoStart}
              onChange={setAutoStart}
              ariaLabel="创建后立即启动"
            />
          </label>
          <label className="flex cursor-pointer items-center justify-between gap-2 rounded-md border border-line bg-surface px-3 py-2">
            <span className="text-xs font-medium text-fg-2">强制重新拉取最新镜像</span>
            <ToggleSwitch
              checked={pullAlways}
              onChange={setPullAlways}
              ariaLabel="强制重新拉取最新镜像"
            />
          </label>
        </div>
        </>
        )}
        </m.div>

        {error && <InlineAlert message={error} />}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line bg-surface-2 px-5 py-3">
          <div className="flex items-center gap-2">
            {step > 0 && (
              <button type="button" disabled={submitting} onClick={() => goToStep(step - 1)} className="dv-btn-secondary">
                上一步
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button type="button" disabled={submitting} onClick={onClose} className="dv-btn-secondary">
              取消
            </button>
            {step < CREATE_STEPS.length - 1 && (
              <button type="button" disabled={submitting} onClick={() => goToStep(step + 1)} className="dv-btn-secondary">
                下一步
              </button>
            )}
            <button type="submit" disabled={submitting} className="dv-btn-primary">
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              创建容器
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
