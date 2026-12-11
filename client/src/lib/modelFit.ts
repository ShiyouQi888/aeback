import type { GpuInfo, LocalModel } from '../api/tauri';
import type { HubModel } from '../data/modelCatalog';

/**
 * 模型显存 / 速度估算（模型广场的精选目录与在线搜索结果共用）
 *
 * 公式集中在这里，便于核对与调整：
 *   - 显存需求 = 权重体积 × 1.45（含 KV cache 与计算缓冲）
 *   - 可用显存 = 总显存 - 1GB（给系统留一点）
 *   - 速度 = 30 tok/s × (8.4GB / 权重体积)，放不进显存时按 15% 计
 *   - MoE 模型可用 --n-cpu-moe 把专家层放内存，显存需求放宽到 2.2 倍
 */

/** 显存需求：实测 llama.cpp 加载 Q4 模型时，权重之外还有 KV cache 和计算缓冲 */
const VRAM_OVERHEAD = 1.45;
/** 可用显存：总显存留 1GB 给系统，别把卡吃满 */
export const VRAM_RESERVED_GB = 1;
/** 速度基准：RTX 5060 Ti 16GB 上 Qwen3-14B Q4_K_M（8.4GB）实测 22–45 tok/s，取中位 30 */
const BASELINE_TOKS = 30;
const BASELINE_SIZE_GB = 8.4;
/** 放不进显存时走 CPU/内存，速度按显存直跑的 15% 计 */
const CPU_FALLBACK_RATIO = 0.15;
/** MoE 可用 --n-cpu-moe 把专家层放内存，显存需求允许放宽到 2.2 倍 */
const MOE_OFFLOAD_FACTOR = 2.2;

export type Fit = 'ok' | 'partial' | 'too-big';

/** 纯估算结果（不含模型本身） */
export interface FitEstimate {
  vramNeedGb: number;
  fit: Fit;
  estTokS: number;
  lowTokS: number;
  highTokS: number;
}

/** 精选目录里的一行：估算结果 + 模型 + 是否已下载 */
export interface EvaluatedModel extends FitEstimate {
  model: HubModel;
  downloaded: boolean;
}

/** 本机显卡能否用来判断（浏览器预览 / 无 NVIDIA GPU 时为 false） */
export function gpuReady(gpu: GpuInfo | null): gpu is GpuInfo {
  return gpu !== null && gpu.memoryTotalMb > 0;
}

/** 推理可用显存（GB）；无法判断时按 0 处理，页面会另提示「无法判断」 */
export function vramAvailGb(gpu: GpuInfo | null): number {
  return gpuReady(gpu)
    ? Math.max(0, gpu.memoryTotalMb / 1024 - VRAM_RESERVED_GB)
    : 0;
}

/**
 * 估算某个权重体积在本机显存下的可用性与速度。
 * vramAvailGb 为 0（没显卡）时全部判定为放不下，调用方据此显示「无法判断」。
 */
export function evaluate(
  sizeGb: number,
  availGb: number,
  moe = false,
): FitEstimate {
  const vramNeedGb = sizeGb * VRAM_OVERHEAD;

  let fit: Fit;
  if (vramNeedGb <= availGb) {
    fit = 'ok';
  } else if (moe && vramNeedGb <= availGb * MOE_OFFLOAD_FACTOR) {
    // 混合专家：非专家层放显存，专家层用 --n-cpu-moe 放内存，速度会掉但能跑
    fit = 'partial';
  } else {
    fit = 'too-big';
  }

  // 体积异常（0 或负数）时避免除零，按极小文件处理
  const safeSizeGb = sizeGb > 0 ? sizeGb : 0.01;
  // 简化模型：同代卡按「显存带宽 ≈ 容量 × 常数」粗估，速度与权重体积近似成反比
  const baseTokS = BASELINE_TOKS * (BASELINE_SIZE_GB / safeSizeGb);
  const estTokS = fit === 'ok' ? baseTokS : baseTokS * CPU_FALLBACK_RATIO;

  return {
    vramNeedGb,
    fit,
    estTokS,
    lowTokS: Math.round(estTokS * 0.7),
    highTokS: Math.round(estTokS * 1.3),
  };
}

/** 已下载判断：本地模型名或文件名包含目录里的模型 id（大小写不敏感） */
export function isDownloaded(model: HubModel, localModels: LocalModel[]): boolean {
  const key = model.id.toLowerCase();
  return localModels.some((m) => `${m.name} ${m.fileName}`.toLowerCase().includes(key));
}

/** 在线结果：按 GGUF 文件名精确匹配本地已下载文件（大小写不敏感） */
export function hasLocalFile(fileName: string, localModels: LocalModel[]): boolean {
  const key = fileName.toLowerCase();
  return localModels.some((m) => m.fileName.toLowerCase() === key);
}
