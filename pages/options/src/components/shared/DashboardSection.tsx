import type React from 'react';

interface DashboardSectionProps {
  title: string;
  subtitle: string;
  children: React.ReactNode;
  contentClassName?: string;
  isOverflowVisible?: boolean;
  /** A control at the right of the header, such as an add button. */
  action?: React.ReactNode;
  /** Anchor for Find a setting and deep links. */
  id?: string;
}

export const DashboardSection: React.FC<DashboardSectionProps> = ({ title, subtitle, children, contentClassName, isOverflowVisible = false, action, id }) => (
  <section id={id} className={`wg-section ${isOverflowVisible ? '' : 'overflow-hidden'}`}>
    <div className="wg-section-head">
      <div className="min-w-40 flex-1">
        <h2>{title}</h2>
        <p>{subtitle}</p>
      </div>
      {action}
    </div>
    <div className={contentClassName}>{children}</div>
  </section>
);
