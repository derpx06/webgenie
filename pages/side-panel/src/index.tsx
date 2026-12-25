import { createRoot } from 'react-dom/client';
import { withErrorBoundary } from '@extension/shared';
import '@src/index.css';
import '@src/design.css';
import { t } from '@extension/i18n';
import SidePanel from '@src/SidePanel';

/**
 * A render throw used to leave a blank white pane with no way out: no message, no reload, and the task it was
 * watching still running in the background with nothing reporting on it.
 */
const Fallback = (
  <div
    style={{
      padding: '24px 20px',
      fontFamily: 'system-ui, sans-serif',
      fontSize: 14,
      lineHeight: 1.6,
      display: 'flex',
      flexDirection: 'column',
      gap: 12,
      alignItems: 'flex-start',
    }}>
    <strong style={{ fontSize: 15 }}>{t('panel_crashed_title')}</strong>
    <span style={{ opacity: 0.75 }}>{t('panel_crashed_body')}</span>
    <button
      type="button"
      onClick={() => location.reload()}
      style={{ padding: '6px 14px', borderRadius: 6, cursor: 'pointer', border: '1px solid currentColor', background: 'transparent', color: 'inherit', font: 'inherit' }}>
      {t('panel_crashed_reload')}
    </button>
  </div>
);

const Panel = withErrorBoundary(SidePanel, Fallback);

function init() {
  const appContainer = document.querySelector('#app-container');
  if (!appContainer) {
    throw new Error('Can not find #app-container');
  }
  const root = createRoot(appContainer);
  root.render(<Panel />);
}

init();
