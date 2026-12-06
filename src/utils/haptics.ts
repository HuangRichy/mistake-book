import { Capacitor } from '@capacitor/core';
import { Haptics, ImpactStyle, NotificationType } from '@capacitor/haptics';
import { harmonyVibrate, isNativeHarmonyPlatform } from './harmonyBridge';

/**
 * 判断当前是否处于可调用原生线性马达的 Capacitor 平台
 */
function canUseNativeHaptics(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

/**
 * 轻度物理冲击触感（角点按下、次级按钮、抽屉轻触）
 */
async function impactLight(): Promise<void> {
  if (isNativeHarmonyPlatform()) {
    harmonyVibrate('light');
    return;
  }
  if (!canUseNativeHaptics()) return;
  try {
    await Haptics.impact({ style: ImpactStyle.Light });
  } catch {
    // 静默降级，确保不影响交互主流程
  }
}

/**
 * 中度物理冲击触感（主操作确认、拍照、导出备份）
 */
async function impactMedium(): Promise<void> {
  if (isNativeHarmonyPlatform()) {
    harmonyVibrate('medium');
    return;
  }
  if (!canUseNativeHaptics()) return;
  try {
    await Haptics.impact({ style: ImpactStyle.Medium });
  } catch {
    // 静默降级
  }
}

/**
 * 选择器刻度触感（Tab 切换、分段控制器、学科药丸、复选框）
 */
async function selection(): Promise<void> {
  if (isNativeHarmonyPlatform()) {
    harmonyVibrate('selection');
    return;
  }
  if (!canUseNativeHaptics()) return;
  try {
    await Haptics.selectionChanged();
  } catch {
    // 静默降级
  }
}

/**
 * 成功通知触感（入库保存、同步完成、连通测试成功）
 */
async function notifySuccess(): Promise<void> {
  if (isNativeHarmonyPlatform()) {
    harmonyVibrate('success');
    return;
  }
  if (!canUseNativeHaptics()) return;
  try {
    await Haptics.notification({ type: NotificationType.Success });
  } catch {
    // 静默降级
  }
}

/**
 * 警告/错误通知触感（删除确认、校验失败、请求报错）
 */
async function notifyWarning(): Promise<void> {
  if (isNativeHarmonyPlatform()) {
    harmonyVibrate('warning');
    return;
  }
  if (!canUseNativeHaptics()) return;
  try {
    await Haptics.notification({ type: NotificationType.Warning });
  } catch {
    // 静默降级
  }
}

export const haptics = {
  impactLight,
  impactMedium,
  selection,
  notifySuccess,
  notifyWarning,
};
