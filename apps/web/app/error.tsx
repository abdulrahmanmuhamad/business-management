'use client';

import { Button, StatusPanel } from '@bm/ui';

export default function WorkspaceError({ reset }: { readonly reset: () => void }) {
  return <div className="page-card"><StatusPanel state="error" title="Workspace temporarily unavailable">
    <p>We could not load this view. Try loading the current workspace again.</p>
    <Button type="button" onClick={reset}>Try again</Button>
  </StatusPanel></div>;
}
