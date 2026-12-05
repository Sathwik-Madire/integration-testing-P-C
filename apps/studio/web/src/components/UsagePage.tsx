import { ArrowLeft } from 'lucide-react';
import { pageShell, secondary } from '../lib/ui';
import { useCost } from '../hooks/useCost';
import { CostCard } from './outputs/MigrationReportView';
import { PageHeader, PageTitle } from './PageHeader';

/** The full token and cost picture of one project, opened from the top bar's chip. */
export function UsagePage({ slug }: { slug: string }) {
  const { cost, error } = useCost(slug, true, true);
  return (
    <div className={pageShell}>
      <PageHeader>
        <div className="flex min-w-0 items-center gap-4">
          <button type="button" onClick={() => { window.location.hash = `#/p/${slug}`; }} className={`${secondary} inline-flex shrink-0 items-center gap-2 bg-surface font-medium`}><ArrowLeft size={16} aria-hidden="true" />Back to project</button>
          <PageTitle title="Token and cost" info={`Tokens used and what they cost for ${slug}, in total, by model and by stage.`} />
        </div>
      </PageHeader>
      {error && <p role="alert" className="mt-3 text-label text-red-700">{error}</p>}
      {cost ? <CostCard cost={cost} /> : !error && <p className="mt-3 text-haze">Reading usage…</p>}
    </div>
  );
}
