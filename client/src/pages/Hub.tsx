import { useEffect, useMemo, useRef, useState } from 'react';
import { MODEL_CATALOG } from '../data/modelCatalog';
import type { HubModel } from '../data/modelCatalog';
import { useSystemStore } from '../store/system';
import { useUiStore, type Lang } from '../store/ui';
import { useT } from '../i18n';
import { inTauri, native } from '../api/tauri';
import { openExternal } from '../lib/openExternal';
import type { DownloadProgress, HubResult } from '../api/tauri';
import {
  evaluate,
  gpuReady,
  hasLocalFile,
  isDownloaded,
  vramAvailGb,
} from '../lib/modelFit';
import type { Fit } from '../lib/modelFit';

type Mode = 'catalog' | 'online';
type SortKey = 'size-asc' | 'size-desc' | 'speed-desc';

/** 在线模式首次进入时自动搜索的关键词 */
const DEFAULT_ONLINE_QUERY = 'Qwen3';
const ONLINE_SEARCH_LIMIT = 20;
/** 下载进度轮询间隔 */
const PROGRESS_POLL_MS = 800;
/** downloadModel 返回后 Rust 后台线程可能隔几百毫秒才置 active，给一点宽限 */
const PROGRESS_START_GRACE_MS = 3000;

const GB_IN_BYTES = 1024 * 1024 * 1024;

function errText(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.replace(/^Error:\s*/, '');
}

/** 字节转 MB（一位小数） */
function toMb(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1);
}

/** 按当前语言取模型点评 */
function noteFor(model: HubModel, lang: Lang): string {
  return lang === 'zh' ? model.note : (model.noteEn ?? model.note);
}

function FitPill({ fit }: { fit: Fit }) {
  const t = useT();
  if (fit === 'ok') return <span className="pill on">{t('hub.fitOk')}</span>;
  if (fit === 'partial') return <span className="pill neutral">{t('hub.fitPartial')}</span>;
  return <span className="pill off">{t('hub.fitTooBig')}</span>;
}

/** 在线搜索加载中的骨架表 */
function OnlineSkeleton() {
  return (
    <tbody>
      {[0, 1, 2, 3].map((row) => (
        <tr key={row}>
          <td>
            <div className="skeleton" style={{ width: 190 }} />
            <div className="skeleton" style={{ width: 140, marginTop: 7, height: 9 }} />
          </td>
          <td>
            <div className="skeleton" style={{ width: 52 }} />
          </td>
          <td>
            <div className="skeleton" style={{ width: 64 }} />
          </td>
          <td>
            <div className="skeleton" style={{ width: 52 }} />
          </td>
          <td>
            <div className="skeleton" style={{ width: 84 }} />
          </td>
          <td>
            <div className="skeleton" style={{ width: 72 }} />
          </td>
          <td>
            <div className="skeleton" style={{ width: 58 }} />
          </td>
        </tr>
      ))}
    </tbody>
  );
}

export function HubPage() {
  const { gpu, localModels, settings } = useSystemStore();
  const lang = useUiStore((s) => s.lang);
  const t = useT();

  const [mode, setMode] = useState<Mode>('catalog');

  /* 精选目录 */
  const [query, setQuery] = useState('');
  const [onlyRunnable, setOnlyRunnable] = useState(false);
  const [sort, setSort] = useState<SortKey>('size-asc');

  /* 在线搜索 */
  const [onlineQuery, setOnlineQuery] = useState(DEFAULT_ONLINE_QUERY);
  const [results, setResults] = useState<HubResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);
  const [searchError, setSearchError] = useState('');

  /* 应用内下载 */
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [speedMps, setSpeedMps] = useState<number | null>(null);
  const [downloadError, setDownloadError] = useState('');
  const [downloadedFile, setDownloadedFile] = useState('');
  /** 精选目录里正在解析 HF 文件的模型 id */
  const [resolving, setResolving] = useState('');
  /** 精选目录发起的下载（记录行 id 与解析出的文件名，用于行内显示进度） */
  const [catalogPending, setCatalogPending] = useState<{ id: string; file: string } | null>(null);

  const pollRef = useRef<number | null>(null);
  const autoSearchedRef = useRef(false);
  const activeFileRef = useRef('');
  const seenActiveRef = useRef(false);
  const startedAtRef = useRef(0);
  const lastBytesRef = useRef(0);
  const lastTickRef = useRef(0);
  /** 每次发起/取消下载自增，用于丢弃「取消后仍返回」的旧请求 */
  const downloadSeqRef = useRef(0);

  const gpuUsable = gpuReady(gpu);
  // 没显卡（浏览器预览 / 无 NVIDIA GPU）时显存按 0 处理
  const availGb = vramAvailGb(gpu);

  const memPct =
    gpu && gpu.memoryTotalMb > 0
      ? Math.round((gpu.memoryUsedMb / gpu.memoryTotalMb) * 100)
      : 0;

  const evaluated = useMemo(
    () =>
      MODEL_CATALOG.map((model) => ({
        model,
        ...evaluate(model.sizeGb, availGb, model.moe),
        downloaded: isDownloaded(model, localModels),
      })),
    [availGb, localModels],
  );

  const okCount = evaluated.filter((r) => r.fit === 'ok').length;
  const partialCount = evaluated.filter((r) => r.fit === 'partial').length;

  const keyword = query.trim().toLowerCase();
  const visible = evaluated
    .filter((r) => {
      // 「本机可用」包含 ok 和 MoE 的 partial（能跑，只是要 offload）
      if (onlyRunnable && r.fit === 'too-big') return false;
      if (!keyword) return true;
      return [r.model.name, r.model.family, ...r.model.tags, ...(r.model.tagsEn ?? [])]
        .join(' ')
        .toLowerCase()
        .includes(keyword);
    })
    .sort((a, b) => {
      if (sort === 'size-asc') return a.model.sizeGb - b.model.sizeGb;
      if (sort === 'size-desc') return b.model.sizeGb - a.model.sizeGb;
      return b.estTokS - a.estTokS;
    });

  /* ---------- 在线搜索 ---------- */

  async function runSearch(raw?: string) {
    const q = (raw ?? onlineQuery).trim();
    if (!q || searching || !inTauri) return;
    setSearching(true);
    setSearched(true);
    setSearchError('');
    setDownloadError('');
    setDownloadedFile('');
    try {
      const list = await native.hubSearch(q, ONLINE_SEARCH_LIMIT);
      setResults(list);
    } catch (e) {
      setResults([]);
      setSearchError(t('hub.online.searchFailed', { detail: errText(e) }));
    } finally {
      setSearching(false);
    }
  }

  /* ---------- 应用内下载 + 进度轮询 ---------- */

  const stopPolling = () => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  async function finishDownload(fileName: string) {
    stopPolling();
    setProgress(null);
    setSpeedMps(null);
    setDownloadedFile(fileName);
    // 下载落到「设置 → 模型文件目录」，刷新本地模型清单
    await useSystemStore.getState().refreshModels();
  }

  async function pollOnce() {
    let p: DownloadProgress;
    try {
      p = await native.downloadProgress();
    } catch (e) {
      stopPolling();
      setProgress(null);
      setSpeedMps(null);
      setDownloadError(t('hub.online.downloadFailed', { detail: errText(e) }));
      return;
    }
    setProgress(p);

    const now = Date.now();
    if (p.active) {
      seenActiveRef.current = true;
      const prevBytes = lastBytesRef.current;
      const elapsed = now - lastTickRef.current;
      if (prevBytes > 0 && elapsed > 0 && p.receivedBytes > prevBytes) {
        setSpeedMps((p.receivedBytes - prevBytes) / (elapsed / 1000) / 1024 / 1024);
      }
      lastBytesRef.current = p.receivedBytes;
      lastTickRef.current = now;
      return;
    }

    if (p.error) {
      stopPolling();
      setProgress(null);
      setSpeedMps(null);
      // 中断时提示可以续传（Rust 侧已保留 .part，再次点击会 -C - 续传）
      setDownloadError(t('hub.download.interrupted'));
      return;
    }

    // 刚发起时 Rust 后台线程可能还没置 active，给一个宽限期
    if (
      !seenActiveRef.current &&
      p.receivedBytes === 0 &&
      now - startedAtRef.current < PROGRESS_START_GRACE_MS
    ) {
      return;
    }

    await finishDownload(p.fileName || activeFileRef.current);
  }

  function beginPolling(fileName: string) {
    stopPolling();
    activeFileRef.current = fileName;
    seenActiveRef.current = false;
    startedAtRef.current = Date.now();
    lastBytesRef.current = 0;
    lastTickRef.current = Date.now();
    pollRef.current = window.setInterval(() => {
      void pollOnce();
    }, PROGRESS_POLL_MS);
    void pollOnce();
  }

  const startDownload = async (r: HubResult) => {
    if (!inTauri || progress) return;
    const currentSettings = useSystemStore.getState().settings;
    if (!currentSettings) return;

    const seq = downloadSeqRef.current + 1;
    downloadSeqRef.current = seq;

    setDownloadError('');
    setDownloadedFile('');
    setSpeedMps(null);
    setProgress({
      active: true,
      fileName: r.file,
      receivedBytes: 0,
      totalBytes: 0,
      error: '',
      attempt: 1,
      maxAttempts: 8,
      status: 'running',
    });
    activeFileRef.current = r.file;
    startedAtRef.current = Date.now();

    try {
      const report = await native.downloadModel(
        currentSettings,
        r.url,
        r.file,
        Math.round(r.sizeGb * GB_IN_BYTES),
      );
      // 等待期间用户点了取消：不要再启动轮询
      if (seq !== downloadSeqRef.current) return;
      if (!report.ok) {
        setProgress(null);
        setDownloadError(t('hub.online.downloadFailed', { detail: report.message }));
        return;
      }
    } catch (e) {
      if (seq !== downloadSeqRef.current) return;
      setProgress(null);
      setDownloadError(t('hub.online.downloadFailed', { detail: errText(e) }));
      return;
    }
    beginPolling(r.file);
  };

  /** 精选目录的「下载」：按钉死的 HF 仓库取精确文件，再复用下载流程 */
  const downloadFromCatalog = async (model: HubModel) => {
    if (!inTauri || progress || resolving) return;
    setResolving(model.id);
    setDownloadError('');
    setDownloadedFile('');
    try {
      // 目录里每条都钉了 hfRepo，直接用仓库+量化取文件，避免搜索到变体（uncensored/蒸馏/不同代）
      const best = await native.hubRepoFile(model.hfRepo, model.quant);
      setCatalogPending({ id: model.id, file: best.file });
      await startDownload(best);
    } catch (e) {
      setDownloadError(errText(e));
      setCatalogPending(null);
    } finally {
      setResolving('');
    }
  };

  /** 下载结束后清掉精选行的高亮 */
  useEffect(() => {
    if (!progress) setCatalogPending(null);
  }, [progress]);

  const cancelDownload = async () => {
    if (!inTauri) return;
    downloadSeqRef.current += 1;
    try {
      const report = await native.cancelDownload();
      if (!report.ok) {
        setDownloadError(t('hub.online.downloadFailed', { detail: report.message }));
      }
    } catch (e) {
      setDownloadError(t('hub.online.downloadFailed', { detail: errText(e) }));
    }
    stopPolling();
    setProgress(null);
    setSpeedMps(null);
  };

  /* 进入在线模式：若上次下载还在跑（切走再切回 / 重新挂载），恢复显示与轮询 */
  useEffect(() => {
    if (mode !== 'online' || !inTauri) return;
    let cancelled = false;
    native
      .downloadProgress()
      .then((p) => {
        if (cancelled) return;
        if (!p.active) {
          // 切走期间下载可能已经完成：补刷新一次本地模型清单（不重复弹提示）
          if (!p.error && p.fileName && p.receivedBytes > 0) {
            void useSystemStore.getState().refreshModels();
          }
          return;
        }
        activeFileRef.current = p.fileName;
        seenActiveRef.current = true;
        setProgress(p);
        beginPolling(p.fileName);
      })
      .catch(() => {
        /* 拿不到进度就等用户主动下载，不必打扰 */
      });
    return () => {
      cancelled = true;
      stopPolling();
    };
    // beginPolling 只依赖 ref，effect 只在模式切换时重跑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  const catalogPercent =
    progress && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100))
      : 0;

  const switchMode = (next: Mode) => {
    setMode(next);
    if (next === 'online' && !autoSearchedRef.current) {
      autoSearchedRef.current = true;
      // 首次进入在线模式：预填词已就绪，自动搜一次
      if (inTauri) void runSearch(DEFAULT_ONLINE_QUERY);
    }
  };

  return (
    <>
      <div className="page-head">
        <h1>{t('hub.title')}</h1>
        <p>{t('hub.subtitle')}</p>
      </div>

      <div style={{ display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap', alignItems: 'center' }}>
        <button
          type="button"
          className={`chip ${mode === 'catalog' ? 'on' : ''}`}
          onClick={() => switchMode('catalog')}
        >
          <span className="dot" />
          {t('hub.modeCatalog')}
        </button>
        <button
          type="button"
          className={`chip ${mode === 'online' ? 'on' : ''}`}
          onClick={() => switchMode('online')}
        >
          <span className="dot" />
          {t('hub.modeOnline')}
        </button>
        <span className="muted" style={{ marginLeft: 4 }}>
          {mode === 'catalog' ? t('hub.catalogHint') : t('hub.online.hint')}
        </span>
      </div>

      {mode === 'catalog' && downloadError && <div className="error">{downloadError}</div>}

      {!gpuUsable && <div className="notice">{t('hub.noGpuNotice')}</div>}

      <div className="grid-4">
        <div className="metric">
          <div className="label">{t('hub.metricGpu')}</div>
          <div className="value" style={{ fontSize: 17 }}>
            {gpu?.name ?? t('hub.notDetected')}
          </div>
          <div className="hint">
            {gpu ? t('hub.utilization', { value: gpu.utilization }) : t('hub.noGpuHint')}
          </div>
        </div>

        <div className="metric">
          <div className="label">{t('hub.metricVram')}</div>
          <div className="value">
            {gpu ? (gpu.memoryUsedMb / 1024).toFixed(1) : '—'}
            <small>/ {gpu ? (gpu.memoryTotalMb / 1024).toFixed(0) : '—'} GB</small>
          </div>
          {gpu && (
            <div className={`bar ${memPct > 88 ? 'danger' : memPct > 70 ? 'warn' : ''}`}>
              <i style={{ width: `${memPct}%` }} />
            </div>
          )}
          <div className="hint">
            {gpuUsable ? t('hub.vramUsable', { gb: availGb.toFixed(1) }) : t('hub.noGpu')}
          </div>
        </div>

        <div className="metric">
          <div className="label">{t('hub.metricRunnable')}</div>
          <div className="value">
            {gpuUsable ? okCount : '—'}
            <small>{t('hub.ofTotal', { total: MODEL_CATALOG.length })}</small>
          </div>
          <div className="hint">
            {gpuUsable ? t('hub.partialHint', { count: partialCount }) : t('hub.noGpuNoJudge')}
          </div>
        </div>

        <div className="metric">
          <div className="label">{t('hub.metricLocal')}</div>
          <div className="value">
            {localModels.length}
            <small>{t('hub.ggufSuffix')}</small>
          </div>
          <div className="hint">{t('hub.localHint')}</div>
        </div>
      </div>

      {mode === 'catalog' ? (
        <>
          <div className="card" style={{ marginTop: 18 }}>
            <div className="card-title">
              {t('hub.filter')}
              <span className="sub">
                {t('hub.visible', { total: MODEL_CATALOG.length, shown: visible.length })}
              </span>
            </div>
            <div
              style={{ display: 'flex', gap: 14, alignItems: 'flex-end', flexWrap: 'wrap' }}
            >
              <div className="field" style={{ flex: 1, minWidth: 220, marginBottom: 0 }}>
                <label htmlFor="hub-search">{t('hub.search')}</label>
                <input
                  id="hub-search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('hub.searchPlaceholder')}
                />
              </div>
              <label className="field-check" style={{ paddingBottom: 10 }}>
                <input
                  type="checkbox"
                  checked={onlyRunnable}
                  onChange={(e) => setOnlyRunnable(e.target.checked)}
                />
                {t('hub.onlyRunnable')}
              </label>
              <div className="field" style={{ width: 160, marginBottom: 0 }}>
                <label htmlFor="hub-sort">{t('hub.sort')}</label>
                <select
                  id="hub-sort"
                  value={sort}
                  onChange={(e) => setSort(e.target.value as SortKey)}
                >
                  <option value="size-asc">{t('hub.sortSizeAsc')}</option>
                  <option value="size-desc">{t('hub.sortSizeDesc')}</option>
                  <option value="speed-desc">{t('hub.sortSpeedDesc')}</option>
                </select>
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-title">
              {t('hub.catalog')}
              <span className="sub">
                {gpuUsable
                  ? t('hub.catalogSubVram', { gb: availGb.toFixed(1) })
                  : t('hub.noGpuShort')}
                {t('hub.catalogSubLocal', { count: localModels.length })}
              </span>
            </div>

            {visible.length === 0 ? (
              <div className="empty">
                <div className="icon">◫</div>
                <div>{t('hub.emptyTitle')}</div>
                <div style={{ fontSize: 12, marginTop: 6 }}>{t('hub.emptyDesc')}</div>
                <button
                  className="btn btn-ghost btn-sm"
                  style={{ marginTop: 14 }}
                  onClick={() => {
                    setQuery('');
                    setOnlyRunnable(false);
                  }}
                >
                  {t('hub.clearFilters')}
                </button>
              </div>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>{t('hub.thModel')}</th>
                    <th>{t('hub.thParams')}</th>
                    <th>{t('hub.thQuant')}</th>
                    <th>{t('hub.thSize')}</th>
                    <th>{t('hub.thVram')}</th>
                    <th>{t('hub.thRunnable')}</th>
                    <th>{t('hub.thSpeed')}</th>
                    <th>{t('hub.thActions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((r) => {
                    const note = noteFor(r.model, lang);
                    const tags = lang === 'zh' ? r.model.tags : (r.model.tagsEn ?? r.model.tags);
                    return (
                      <tr key={r.model.id}>
                        <td>
                          <div
                            style={{
                              fontWeight: 550,
                              display: 'flex',
                              alignItems: 'center',
                              gap: 8,
                            }}
                          >
                            <span>{r.model.name}</span>
                            {r.model.moe && <span className="pill neutral">MoE</span>}
                          </div>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 6,
                              marginTop: 5,
                              flexWrap: 'wrap',
                            }}
                          >
                            <span className="muted">{r.model.family}</span>
                            {tags.map((tag) => (
                              <span key={tag} className="pill neutral">
                                {tag}
                              </span>
                            ))}
                          </div>
                          {note && (
                            <div className="muted" style={{ marginTop: 5 }}>
                              {note}
                            </div>
                          )}
                        </td>
                        <td>{r.model.paramsB}B</td>
                        <td className="mono">{r.model.quant}</td>
                        <td>{r.model.sizeGb.toFixed(1)} GB</td>
                        <td title={t('hub.vramTitle')}>{r.vramNeedGb.toFixed(1)} GB</td>
                        <td>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 6,
                              flexWrap: 'wrap',
                            }}
                          >
                            {gpuUsable ? (
                              <FitPill fit={r.fit} />
                            ) : (
                              <span className="pill neutral">{t('hub.fitUnknown')}</span>
                            )}
                            {r.downloaded && (
                              <span className="pill on">{t('hub.downloaded')}</span>
                            )}
                          </div>
                        </td>
                        <td>
                          {gpuUsable ? (
                            <>
                              {r.lowTokS}–{r.highTokS}
                              <span className="muted"> tok/s</span>
                            </>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td style={{ minWidth: 190 }}>
                          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                            {catalogPending?.id === r.model.id && progress ? (
                              <div style={{ minWidth: 140 }}>
                                <div
                                  style={{
                                    display: 'flex',
                                    justifyContent: 'space-between',
                                    gap: 8,
                                  }}
                                >
                                  <span className="mono">
                                    {progress.totalBytes > 0
                                      ? `${catalogPercent}%`
                                      : t('hub.online.receivedMb', {
                                          mb: toMb(progress.receivedBytes),
                                        })}
                                  </span>
                                  <span className="muted">
                                    {t('hub.catalog.title')}
                                  </span>
                                </div>
                                <div className="bar">
                                  <i style={{ width: `${catalogPercent}%` }} />
                                </div>
                                <button
                                  className="btn btn-ghost btn-sm"
                                  style={{ marginTop: 6 }}
                                  onClick={() => void cancelDownload()}
                                  disabled={!inTauri}
                                >
                                  {t('common.cancel')}
                                </button>
                              </div>
                            ) : (
                              <button
                                className="btn btn-primary btn-sm"
                                onClick={() => void downloadFromCatalog(r.model)}
                                disabled={
                                  !inTauri || progress !== null || resolving !== '' || !settings
                                }
                                title={!inTauri ? t('common.browserMode') : undefined}
                              >
                                {resolving === r.model.id
                                  ? t('hub.catalog.resolving')
                                  : r.downloaded
                                    ? t('hub.downloaded')
                                    : t('hub.catalog.download')}
                              </button>
                            )}
                            <button
                              className="btn btn-ghost btn-sm"
                              onClick={() => openExternal(r.model.url)}
                            >
                              {t('hub.openPage')}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="card" style={{ marginTop: 18 }}>
            <div className="card-title">
              {t('hub.online.searchTitle')}
              <span className="sub">{t('hub.online.searchSub')}</span>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void runSearch();
              }}
              style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}
            >
              <div className="field" style={{ flex: 1, minWidth: 240, marginBottom: 0 }}>
                <label htmlFor="hub-online-search">{t('hub.search')}</label>
                <input
                  id="hub-online-search"
                  value={onlineQuery}
                  onChange={(e) => setOnlineQuery(e.target.value)}
                  placeholder={t('hub.online.searchPlaceholder')}
                  disabled={!inTauri}
                />
              </div>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={!inTauri || searching || onlineQuery.trim() === ''}
              >
                {searching ? (
                  <>
                    <span className="spin">◌</span> {t('hub.online.searching')}
                  </>
                ) : (
                  t('hub.online.search')
                )}
              </button>
            </form>
            {!inTauri && <div className="notice">{t('common.browserMode')}</div>}
          </div>

          {searchError && <div className="error">{searchError}</div>}
          {downloadError && <div className="error">{downloadError}</div>}
          {downloadedFile && (
            <div className="notice ok">
              {t('hub.online.downloadDone', { name: downloadedFile })}
            </div>
          )}

          <div className="card">
            <div className="card-title">
              {t('hub.online.results')}
              <span className="sub">{t('hub.online.resultCount', { count: results.length })}</span>
            </div>

            {searching ? (
              <table>
                <thead>
                  <tr>
                    <th>{t('hub.thModel')}</th>
                    <th>{t('hub.thSize')}</th>
                    <th>{t('hub.online.thDownloads')}</th>
                    <th>{t('hub.thVram')}</th>
                    <th>{t('hub.thRunnable')}</th>
                    <th>{t('hub.thSpeed')}</th>
                    <th>{t('hub.thActions')}</th>
                  </tr>
                </thead>
                <OnlineSkeleton />
              </table>
            ) : results.length === 0 ? (
              <div className="empty">
                <div className="icon">⌕</div>
                <div>
                  {!inTauri
                    ? t('common.desktopOnly')
                    : searched
                      ? t('hub.online.emptyTitle')
                      : t('hub.online.idleTitle')}
                </div>
                <div style={{ fontSize: 12, marginTop: 6 }}>
                  {!inTauri ? t('common.browserMode') : t('hub.online.emptyDesc')}
                </div>
              </div>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>{t('hub.thModel')}</th>
                    <th>{t('hub.thSize')}</th>
                    <th>{t('hub.online.thDownloads')}</th>
                    <th>{t('hub.thVram')}</th>
                    <th>{t('hub.thRunnable')}</th>
                    <th>{t('hub.thSpeed')}</th>
                    <th>{t('hub.thActions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {results.map((r) => {
                    const est = evaluate(r.sizeGb, availGb);
                    const rowProgress =
                      progress && progress.fileName === r.file ? progress : null;
                    const rowPercent =
                      rowProgress && rowProgress.totalBytes > 0
                        ? Math.min(
                            100,
                            Math.round(
                              (rowProgress.receivedBytes / rowProgress.totalBytes) * 100,
                            ),
                          )
                        : 0;
                    const downloaded = hasLocalFile(r.file, localModels);
                    return (
                      <tr key={`${r.repo}/${r.file}`}>
                        <td>
                          <div
                            style={{
                              fontWeight: 550,
                              display: 'flex',
                              alignItems: 'center',
                              gap: 8,
                              flexWrap: 'wrap',
                            }}
                          >
                            <span>{r.repo}</span>
                            <span className="pill neutral">{r.quant}</span>
                          </div>
                          <div className="muted" style={{ marginTop: 4 }}>
                            <span className="mono">{r.file}</span>
                          </div>
                        </td>
                        <td>{r.sizeGb.toFixed(1)} GB</td>
                        <td className="num">{r.downloads.toLocaleString()}</td>
                        <td title={t('hub.vramTitle')}>{est.vramNeedGb.toFixed(1)} GB</td>
                        <td>
                          {gpuUsable ? (
                            <FitPill fit={est.fit} />
                          ) : (
                            <span className="pill neutral">{t('hub.fitUnknown')}</span>
                          )}
                        </td>
                        <td>
                          {gpuUsable ? (
                            <>
                              {est.lowTokS}–{est.highTokS}
                              <span className="muted"> tok/s</span>
                            </>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td style={{ minWidth: 160 }}>
                          {rowProgress ? (
                            <div style={{ minWidth: 150 }}>
                              <div
                                style={{
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  gap: 8,
                                }}
                              >
                                <span className="mono">
                                  {rowProgress.totalBytes > 0
                                    ? `${rowPercent}%`
                                    : rowProgress.receivedBytes > 0
                                      ? t('hub.online.receivedMb', {
                                          mb: toMb(rowProgress.receivedBytes),
                                        })
                                      : t('hub.online.starting')}
                                </span>
                                {rowProgress.status === 'retrying' ? (
                                  <span className="muted">
                                    {t('hub.download.retrying', {
                                      attempt: rowProgress.attempt,
                                      max: rowProgress.maxAttempts,
                                    })}
                                  </span>
                                ) : (
                                  speedMps !== null && (
                                    <span className="muted">
                                      {t('hub.online.speed', { speed: speedMps.toFixed(1) })}
                                    </span>
                                  )
                                )}
                              </div>
                              <div className="bar">
                                <i style={{ width: `${rowPercent}%` }} />
                              </div>
                              <button
                                className="btn btn-ghost btn-sm"
                                style={{ marginTop: 7 }}
                                onClick={() => void cancelDownload()}
                                disabled={!inTauri}
                              >
                                {t('common.cancel')}
                              </button>
                            </div>
                          ) : downloaded ? (
                            <span className="pill on">{t('hub.downloaded')}</span>
                          ) : (
                            <button
                              className="btn btn-ghost btn-sm"
                              onClick={() => void startDownload(r)}
                              disabled={!inTauri || progress !== null || !settings}
                              title={!inTauri ? t('common.browserMode') : undefined}
                            >
                              {t('hub.online.download')}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}

      <div className="notice">{t('hub.notice')}</div>
    </>
  );
}
