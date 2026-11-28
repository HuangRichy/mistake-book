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
}

// 云端同步配置
export interface SyncConfig {
  activeProvider: 'none' | 'webdav' | 'supabase';
  webdav?: {
    url: string;
    username: string;
    password: string;
    remoteDir: string;
  };
  supabase?: {
    url: string;
    anonKey: string;
    bucket: string;
  };
  lastSyncAt?: number;
}

// 同步清单结构
export interface SyncManifest {
  version: 1;
  updatedAt: number;
  questions: MistakeQuestion[];
  folders?: FolderItem[];
}

// 云端同步提供方统一接口
export interface SyncProvider {
  id: string;
  testConnection(): Promise<{ ok: boolean; message: string }>;
  pullManifest(): Promise<SyncManifest | null>;
  pushManifest(manifest: SyncManifest): Promise<void>;
  uploadBlob(key: string, blob: Blob): Promise<void>;
  downloadBlob(key: string): Promise<Blob | null>;
}
