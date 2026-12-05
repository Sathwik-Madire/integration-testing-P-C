import { useText } from '../../hooks/useText';
import { Markdown } from '../Markdown';
import { Skeleton } from './Empty';

export function DocumentView({ slug, path }: { slug: string; path: string }) {
  const loaded = useText(slug, path);
  if (loaded.state === 'loading') return <Skeleton />;
  if (loaded.state === 'error') {
    return <p role="alert" className="m-0 py-6 text-plate-ink">{loaded.message}</p>;
  }
  return <Markdown variant="plate">{loaded.text}</Markdown>;
}
