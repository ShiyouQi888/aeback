import { useAppStore } from '../store/app';
import { useT } from '../i18n';

interface SetupNoticeProps {
  need: 'admin' | 'key';
}

/**
 * 未配置凭据时的提示条。
 * 关键作用：不要带着空令牌去请求管理接口，否则用户只会看到一句英文报错。
 */
export function SetupNotice({ need }: SetupNoticeProps) {
  const { config } = useAppStore();
  const t = useT();
  const missing = need === 'admin' ? t('setup.adminToken') : t('setup.apiKey');
  const reason = need === 'admin' ? t('setup.adminReason') : t('setup.keyReason');

  return (
    <div className="notice">
      {t('setup.message', { missing, reason })}
      <button
        className="btn btn-ghost btn-sm"
        style={{ marginLeft: 8 }}
        onClick={() => {
          window.location.hash = 'settings';
        }}
      >
        {t('setup.goSettings')}
      </button>
      {need === 'admin' && (
        <div className="muted" style={{ marginTop: 6 }}>
          {t('setup.currentAddress')} <span className="mono">{config.gatewayUrl}</span> ·{' '}
          {t('setup.tokenLocation')} <span className="mono">data/admin.token</span>
        </div>
      )}
    </div>
  );
}
