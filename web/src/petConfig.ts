/**
 * DevDeck AI 娘桌宠配置、角色花名册、10 帧动作映射（含 4 帧真实交替迈步）与防打扰避让计算。
 */

export type PetId = 'ChatGPT' | 'GLM' | 'Grok' | 'Gemini' | 'Claude' | 'DeepSeek' | 'Qwen' | 'Kimi';
export type PetSelection = 'auto' | PetId;
export type PetState = 'idle' | 'walk' | 'eat' | 'sleep' | 'cute';
export type PetFrame = 'idle' | 'blink' | 'walk1' | 'walk2' | 'walk3' | 'walk4' | 'eat' | 'sleep' | 'cute' | 'drag';
export type PetLineKey = PetState | 'drag' | 'yield' | 'dodge';
export type PetSize = 'sm' | 'md' | 'lg';

export interface PetMeta {
  id: PetId;
  alias: string;
  color: string;
  lines: Record<PetLineKey, string>;
}

export const PET_WALK_FRAMES: ReadonlyArray<PetFrame> = ['walk1', 'walk2', 'walk3', 'walk4'];

export const PET_ALL_FRAMES: ReadonlyArray<PetFrame> = [
  'idle',
  'blink',
  'walk1',
  'walk2',
  'walk3',
  'walk4',
  'eat',
  'sleep',
  'cute',
  'drag',
];

export const PET_ROSTER: ReadonlyArray<PetMeta> = [
  {
    id: 'Gemini',
    alias: '紫娘哈基米',
    color: '#A78BFA',
    lines: {
      idle: '喵～今天也要顺利上线！',
      walk: '哈基米哒哒哒巡逻中 ♪',
      eat: '星星饼干咔嚓咔嚓！',
      sleep: '团成紫猫球呼噜噜…',
      cute: '哈基米双爪卖萌攻击喵 ✦',
      drag: '喵呜？！别拎猫后颈呀！',
      yield: '你忙工作，紫猫乖乖回角落守着～',
      dodge: '喵！给鼠标大人让道！',
    },
  },
  {
    id: 'DeepSeek',
    alias: '大肥鱼',
    color: '#60A5FA',
    lines: {
      idle: '今天也要吃饱白米饭！',
      walk: '甩着鲸尾巡视容器状态～',
      eat: '干饭大肥鱼开动啦～',
      sleep: '冒泡…睡个回笼觉',
      cute: '摸鱼被发现啦嘿嘿！',
      drag: '哇啊！大肥鱼被钓起来啦！',
      yield: '那我先回角落安静摸鱼不打扰你～',
      dodge: '大肥鱼紧急摆尾避让！',
    },
  },
  {
    id: 'Claude',
    alias: '小太阳',
    color: '#F59E0B',
    lines: {
      idle: '先读完日志再改配置',
      walk: '慢慢散步整理排查思路…',
      eat: '喝口红茶休息五分钟',
      sleep: '抱着书本打个盹…',
      cute: '只、只对你笑一下哦',
      drag: '哎呀！书要掉下来了！',
      yield: '你专心干活，我靠边安静陪着',
      dodge: '不好意思，我往旁边挪一点',
    },
  },
  {
    id: 'ChatGPT',
    alias: '白龙',
    color: '#C084FC',
    lines: {
      idle: '白龙娘待命中～',
      walk: '轻盈巡逻一下桌面领地 ♪',
      eat: '啊呜，白白糯米团子～',
      sleep: '呼呼…龙龙小憩一会',
      cute: '给你比个小心心 ♡',
      drag: '呀！龙角不要抓啦！',
      yield: '你在忙，白龙先去角落安静待命～',
      dodge: '让路让路，不挡你操作！',
    },
  },
  {
    id: 'GLM',
    alias: '玄狐',
    color: '#93B4FF',
    lines: {
      idle: '马上就好，别催啦',
      walk: '轻手轻脚踱步巡查中…',
      eat: '偷吃一口热鲷鱼烧…',
      sleep: '拉下眼罩，晚安世界',
      cute: '呜…狐耳只能摸一下',
      drag: '喂！狐尾要甩到你啦！',
      yield: '进入专注模式，我去角落翻书～',
      dodge: '嗖——玄狐闪避！',
    },
  },
  {
    id: 'Grok',
    alias: '金发女王',
    color: '#FBBF24',
    lines: {
      idle: '本小姐今天也很能打',
      walk: '哒哒哒，巡视全场！',
      eat: '哼，草莓塔归我了',
      sleep: 'zzZ…才没偷懒呢',
      cute: '略略略，被萌到了吧！',
      drag: '放开本小姐！皇冠歪啦！',
      yield: '看在你认真干活的份上先靠边站',
      dodge: '哇差点戳到本小姐！',
    },
  },
  {
    id: 'Qwen',
    alias: '千问',
    color: '#818CF8',
    lines: {
      idle: '锦囊里什么都有哦',
      walk: '摇着折扇款款漫步～',
      eat: '软乎乎的小包子～',
      sleep: '暂且歇息片刻',
      cute: '大小姐驾到，闪开 ✦',
      drag: '哎呀，青花小帽要扶不住啦！',
      yield: '你且安心忙碌，我在角落候着',
      dodge: '轻盈侧身让开～',
    },
  },
  {
    id: 'Kimi',
    alias: '月眠',
    color: '#7DD3FC',
    lines: {
      idle: '长日志交给我就好',
      walk: '踏着星光慢慢走过…',
      eat: '星空布丁好好吃…',
      sleep: '抱着月亮睡着了',
      cute: '愿月光照亮你的夜晚',
      drag: '呀…漂浮起来了！',
      yield: '我会安静守在右下角陪你的',
      dodge: '轻轻飘去旁边不挡路～',
    },
  },
];

export const PET_SIZE_PX: Record<PetSize, number> = {
  sm: 92,
  md: 120,
  lg: 152,
};

export const PET_STATE_LABELS: Record<PetState, string> = {
  idle: '待机',
  walk: '散步',
  eat: '喂食',
  sleep: '小憩',
  cute: '卖萌',
};

export interface PetPrefs {
  enabled: boolean;
  selection: PetSelection;
  size: PetSize;
  pos: { right: number; bottom: number } | null;
  autoWalk: boolean;
  smartYield: boolean;
}

const PET_STORAGE_KEY = 'devdeck_pet_prefs_v1';

const DEFAULT_PREFS: PetPrefs = {
  enabled: true,
  selection: 'auto',
  size: 'sm',
  pos: null,
  autoWalk: true,
  smartYield: true,
};

export function readPetPrefs(): PetPrefs {
  try {
    const raw = localStorage.getItem(PET_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw) as Partial<PetPrefs>;
    const validIds = new Set<string>(['auto', ...PET_ROSTER.map((p) => p.id)]);
    const selection: PetSelection =
      typeof parsed.selection === 'string' && validIds.has(parsed.selection)
        ? (parsed.selection as PetSelection)
        : 'auto';
    const size: PetSize =
      parsed.size === 'sm' || parsed.size === 'md' || parsed.size === 'lg' ? parsed.size : DEFAULT_PREFS.size;
    let pos: PetPrefs['pos'] = null;
    if (
      parsed.pos &&
      typeof parsed.pos.right === 'number' &&
      typeof parsed.pos.bottom === 'number' &&
      Number.isFinite(parsed.pos.right) &&
      Number.isFinite(parsed.pos.bottom)
    ) {
      pos = { right: parsed.pos.right, bottom: parsed.pos.bottom };
    }
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
      selection,
      size,
      pos,
      autoWalk: typeof parsed.autoWalk === 'boolean' ? parsed.autoWalk : true,
      smartYield: typeof parsed.smartYield === 'boolean' ? parsed.smartYield : true,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function persistPetPrefs(prefs: PetPrefs): void {
  try {
    localStorage.setItem(PET_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // 忽略本地存储异常
  }
}

export function getPetMeta(id: PetId): PetMeta {
  return PET_ROSTER.find((p) => p.id === id) ?? PET_ROSTER[0];
}

export const PET_ASSET_VERSION = 'v4';

export function getPetSpriteUrl(id: PetId, frame: PetFrame): string {
  return `/pets/${frame}/${id}.png?v=${PET_ASSET_VERSION}`;
}

export function getPetAvatarUrl(id: PetId): string {
  return `/pets/avatars/${id}.png?v=${PET_ASSET_VERSION}`;
}

/** 根据当前启用的 AI 供应商预设/名称/地址匹配对应桌宠角色；未匹配时默认返回 Gemini 紫娘哈基米。 */
export function matchPetByProvider(presetKey = '', name = '', baseUrl = ''): PetId {
  const hay = `${presetKey} ${name} ${baseUrl}`.toLowerCase();
  if (hay.includes('deepseek')) return 'DeepSeek';
  if (hay.includes('claude') || hay.includes('anthropic')) return 'Claude';
  if (hay.includes('gemini') || hay.includes('google') || hay.includes('generativelanguage')) return 'Gemini';
  if (hay.includes('qwen') || hay.includes('dashscope') || hay.includes('aliyuncs')) return 'Qwen';
  if (hay.includes('kimi') || hay.includes('moonshot')) return 'Kimi';
  if (hay.includes('zhipu') || hay.includes('glm') || hay.includes('bigmodel')) return 'GLM';
  if (hay.includes('grok') || hay.includes('x.ai') || hay.includes('xai')) return 'Grok';
  if (hay.includes('openai') || hay.includes('chatgpt') || hay.includes('gpt')) return 'ChatGPT';
  return 'Gemini';
}

export function clampPetPosition(
  right: number,
  bottom: number,
  sizePx: number,
  viewportW: number,
  viewportH: number,
): { right: number; bottom: number } {
  const minPad = 12;
  const maxRight = Math.max(minPad, viewportW - sizePx - minPad);
  const maxBottom = Math.max(16, viewportH - sizePx - 64);
  return {
    right: Math.round(Math.min(maxRight, Math.max(minPad, right))),
    bottom: Math.round(Math.min(maxBottom, Math.max(12, bottom))),
  };
}

/** 计算底部自主巡逻的安全水平区间（宽屏下自动避开左侧导航栏）。 */
export function computePatrolBounds(sizePx: number, viewportW: number): { minRight: number; maxRight: number } {
  const minRight = 18;
  const sidebarSafeLeft = viewportW >= 900 ? 248 : 18;
  const maxRight = Math.max(minRight, Math.round(viewportW - sidebarSafeLeft - sizePx));
  return { minRight, maxRight };
}

/** 根据鼠标水平位置计算向反方向闪避的目标 right 偏移。 */
export function computeDodgeRight(
  petRight: number,
  cursorClientX: number,
  sizePx: number,
  viewportW: number,
  stepPx = 170,
): number {
  const { minRight, maxRight } = computePatrolBounds(sizePx, viewportW);
  const petCenterX = viewportW - petRight - sizePx / 2;
  // 鼠标在桌宠右侧 -> 往左闪（增大 right）；鼠标在桌宠左侧 -> 往右闪（减小 right）
  let nextRight = cursorClientX >= petCenterX ? petRight + stepPx : petRight - stepPx;
  // 如果撞边导致移动空间太小，反向闪避
  if (nextRight > maxRight && petRight - stepPx >= minRight) {
    nextRight = petRight - stepPx;
  } else if (nextRight < minRight && petRight + stepPx <= maxRight) {
    nextRight = petRight + stepPx;
  }
  return Math.round(Math.min(maxRight, Math.max(minRight, nextRight)));
}
