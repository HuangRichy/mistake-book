// [ymin, xmin, ymax, xmax]，0-1000 归一化整数坐标
export type BBox = [number, number, number, number];

// 图像像素净化模式：原样、滤除红蓝批改笔迹、黑白去阴影增强
export type CleanMode = 'original' | 'remove_red_blue' | 'bw_enhance';

// 错题中提取的插图/图形项
export interface FigureItem {
  id: string;
  bbox: BBox;
  cleanMode: CleanMode;
  blobKey: string;
  /** 可选：经 smiles-drawer 校验通过的单分子规范 SMILES */
  smiles?: string;
  /** 可选：插图显示模式（默认 'image' 原图裁剪，可选 'vector' AI 矢量重绘） */
  renderMode?: 'image' | 'vector';
}

// 来源文件夹数据结构（支持云同步 LWW 与软删除墓碑）
export interface FolderItem {
  id: string;
  name: string;
  color?: string;
  createdAt: number;
  updatedAt: number;
  deleted?: boolean;
}

// 错题主记录数据结构
export interface MistakeQuestion {
  id: string;
  sourceBlobKey: string;
  renderMode: 'hybrid' | 'crop_only';
  questionBBox: BBox;
  croppedQuestionBlobKey?: string;
  cropCleanMode?: CleanMode;
  markdownContent: string;
  figures: FigureItem[];
  subject: string;
  folderId?: string;
  tags: string[];
  answerSpaceMm: number;
  userNote?: string;
  aiAnalysis?: string;
  createdAt: number;
  updatedAt: number;
  deleted?: boolean;
}

// 本地 IndexedDB 存储的二进制图片记录
export interface BlobRecord {
  key: string;
  blob: Blob;
  mimeType: string;
  size?: number;
  updatedAt: number;
}

// 视觉大模型（VLM）配置
export interface VlmConfig {
  provider: 'openai' | 'gemini';
  baseUrl: string;
  apiKey: string;
  model: string;
  secretStoredInVault?: boolean;
}

// AI 错题详解模型配置（支持复用 VLM 或独立配置专用大语言模型）
export interface AnalysisModelConfig {
  mode: 'reuse_vlm' | 'custom';
  provider: 'openai' | 'gemini';
  baseUrl: string;
  apiKey: string;
  model: string;
  includeImages: boolean; // 是否附带原题/插图（专用纯文本大模型如 DeepSeek-R1 可关闭，多模态模型可开启）
  secretStoredInVault?: boolean;
}

// 供应商下保存的单个模型项
export interface SavedModelItem {
  id: string;
  modelId: string;
  label?: string;
  supportsVision: boolean;
}

// 多供应商档案（一个供应商可管理多个识图/推理模型）
export interface ModelProviderProfile {
  id: string;
  name: string;
  protocol: 'openai' | 'gemini';
  baseUrl: string;
  apiKey: string;
  models: SavedModelItem[];
  secretStoredInVault?: boolean;
}

// 当前生效的拍题识图与错题详解模型绑定
export interface ActiveModelBindings {
  captureRef: { providerId: string; modelItemId: string } | null;
  analysisMode: 'follow_capture' | 'custom';
  analysisRef: { providerId: string; modelItemId: string } | null;
  analysisIncludeImages: boolean;
}

// 多厂商视觉模型思考控制策略
export type ThinkingPreference = 'off' | 'low' | 'default' | 'on';

// 拍题识图流水线模式：两段极速（先全页定位再并发识字）或单次整页
export type CapturePipelineMode = 'two_stage' | 'single_pass';

// 发往 VLM 的识图压缩清晰度档位（仅影响送图体积，本地原图始终保留 2048 高清）
export type VlmImageQuality = 'fast' | 'balanced' | 'hd';

// 双页摊开教辅/A3 试卷中缝自动切分策略
export type DualPageSplitMode = 'auto' | 'off';

// 多页 PDF / 长文档切片请求参数
export interface FileSliceOptions {
  startPage?: number;
  endPage?: number;
  chunkIndex?: number;
}

// Gemma 4 端侧多模态/推理模型规格目录
export type Gemma4ModelId =
  | 'gemma-4-e2b'
  | 'gemma-4-e4b'
  | 'gemma-4-12b'
  | 'gemma-4-26b-a4b'
  | 'gemma-4-31b';

export interface Gemma4ModelSpec {
  id: Gemma4ModelId;
  name: string;
  parameterLabel: string;
  architecture: 'dense' | 'moe' | 'effective';
  activeParameterLabel?: string;
  contextWindowTokens: number;
  contextLabel: string;
  supportsVision: boolean;
  recommendedTier: 'mobile' | 'tablet' | 'desktop';
}

export const GEMMA4_MODEL_CATALOG: readonly Gemma4ModelSpec[] = [
  {
    id: 'gemma-4-e2b',
    name: 'Gemma 4 E2B',
    parameterLabel: 'E2B',
    architecture: 'effective',
    contextWindowTokens: 131072,
    contextLabel: '128K',
    supportsVision: true,
    recommendedTier: 'mobile',
  },
  {
    id: 'gemma-4-e4b',
    name: 'Gemma 4 E4B',
    parameterLabel: 'E4B',
    architecture: 'effective',
    contextWindowTokens: 131072,
    contextLabel: '128K',
    supportsVision: true,
    recommendedTier: 'mobile',
  },
  {
    id: 'gemma-4-12b',
    name: 'Gemma 4 12B',
    parameterLabel: '12B',
    architecture: 'dense',
    contextWindowTokens: 262144,
    contextLabel: '256K',
    supportsVision: true,
    recommendedTier: 'tablet',
  },
  {
    id: 'gemma-4-26b-a4b',
    name: 'Gemma 4 26B A4B',
    parameterLabel: '26B MoE',
    architecture: 'moe',
    activeParameterLabel: '4B active',
    contextWindowTokens: 262144,
    contextLabel: '256K',
    supportsVision: true,
    recommendedTier: 'desktop',
  },
  {
    id: 'gemma-4-31b',
    name: 'Gemma 4 31B',
    parameterLabel: '31B Dense',
    architecture: 'dense',
    contextWindowTokens: 262144,
    contextLabel: '256K',
    supportsVision: true,
    recommendedTier: 'desktop',
  },
] as const;

// 端侧 ONNX 文档版面检测模型档位（Apache-2.0，按需下载存 IndexedDB）
export type OnnxLayoutModelId =
  | 'pp_doclayout_s'
  | 'pp_doclayout_m'
  | 'pp_doclayout_l_int8'
  | 'pp_doclayout_plus_l';

// 端侧 ONNX 模型下载源
export type OnnxLayoutDownloadSource = 'huggingface' | 'hf_mirror' | 'custom';

// 软件更新通道：正式版（Stable）或快照预览版（Snapshot / Pre-release）
export type UpdateChannel = 'stable' | 'snapshot';

// 高级识图与诊断配置（不影响错题详解模型）
export interface AdvancedCaptureConfig {
  vlmThinkingMode: ThinkingPreference;
  capturePipelineMode: CapturePipelineMode;
  vlmImageQuality: VlmImageQuality;
  dualPageSplitMode: DualPageSplitMode;
  enableVerboseLog: boolean;
  /** 是否启用端侧 ONNX 文档版面检测增强（仅当模型已下载至本地 IndexedDB 时生效） */
  enableOnnxLayout: boolean;
  /** 端侧 ONNX 模型档位（默认极速轻量档 pp_doclayout_s） */
  onnxLayoutModelId: OnnxLayoutModelId;
  /** 端侧 ONNX 模型下载源 */
  onnxLayoutDownloadSource: OnnxLayoutDownloadSource;
  /** 自定义 ONNX 模型 URL（仅当 onnxLayoutDownloadSource === 'custom' 时使用） */
  onnxLayoutCustomUrl: string;
  /** 调试可视化开关：在拍题画布上叠加显示端侧 ONNX 版面参考框（默认关闭） */
  showOnnxLayoutOverlay: boolean;
}

// 云端同步配置
export interface SyncConfig {
  activeProvider: 'none' | 'webdav' | 'supabase';
  webdav?: {
    url: string;
    username: string;
    password: string;
    remoteDir: string;
    allowLanHttp?: boolean;
    secretStoredInVault?: boolean;
  };
  supabase?: {
    url: string;
    anonKey: string;
    bucket: string;
    secretStoredInVault?: boolean;
  };
  lastSyncAt?: number;
}

// 同步清单结构
export interface SyncManifest {
  version: 1;
  updatedAt: number;
  revision?: number;
  questions: MistakeQuestion[];
  folders?: FolderItem[];
  blobSha256?: Record<string, string>;
}

export interface SyncManifestWithMeta {
  manifest: SyncManifest;
  etag?: string | null;
  lastModified?: string | null;
  revision?: number | null;
}

export interface SyncPushManifestOptions {
  expectedEtag?: string | null;
  expectedRevision?: number | null;
  expectedManifestHash?: string | null;
  createOnly?: boolean;
}

export interface SyncPushManifestResult {
  etag?: string | null;
}

// 云端同步提供方统一接口
export interface SyncProvider {
  id: string;
  testConnection(): Promise<{ ok: boolean; message: string }>;
  pullManifest(): Promise<SyncManifest | null>;
  pullManifestWithMeta?(): Promise<SyncManifestWithMeta | null>;
  pushManifest(
    manifest: SyncManifest,
    options?: SyncPushManifestOptions,
  ): Promise<SyncPushManifestResult | void>;
  uploadBlob(key: string, blob: Blob): Promise<void>;
  downloadBlob(key: string): Promise<Blob | null>;
}

// iOS 端内自签名续期与应用更新配置（凭据仅存系统 Keychain，此处仅存非敏感偏好设置）
export interface SelfSigningConfig {
  autoPrepareEnabled: boolean;
  expiryReminderEnabled: boolean;
  removeExtensionsOnSelfRenew: boolean;
  anisetteUrl: string;
  githubMirror: string;
  loopbackIp: string;
}

// 通过端内本地 IPA 安装的其他自签名应用记录（支持 7 天后一键原地续签）
export interface InstalledThirdPartyAppRecord {
  id: string;
  appName: string;
  originalBundleId: string;
  signedBundleId: string;
  version: string;
  buildNumber?: string;
  installedAt: number;
  expiresAt: number | null;
  removeExtensions: boolean;
  cachedIpaPath?: string;
  cachedSizeBytes: number;
}

