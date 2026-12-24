// The run page's actions for the rail and the action bar (PRD 8.3 run row): primary last.
import { usePageActions, type PageAction } from '../../layout/PageActions';

export interface RunPageActionsInput {
  cancellable: boolean;
  ended: boolean;
  /** Where Answer goes, when a question waits. */
  questionHref?: string;
  onCancel: () => void;
  onDelete: () => void;
}

export function useRunPageActions(i: RunPageActionsInput): void {
  const actions: PageAction[] = [];
  if (i.cancellable)
    actions.push({
      id: 'run-cancel',
      label: 'Cancel',
      longLabel: 'Cancel run',
      icon: 'stop',
      kind: 'danger',
      onSelect: i.onCancel,
    });
  if (i.ended)
    actions.push({
      id: 'run-delete',
      label: 'Delete',
      longLabel: 'Delete run',
      icon: 'trash',
      kind: 'danger',
      onSelect: i.onDelete,
    });
  if (i.questionHref)
    actions.push({
      id: 'run-answer',
      label: 'Answer',
      longLabel: 'Answer the open question',
      icon: 'need',
      kind: 'primary',
      to: i.questionHref,
    });
  usePageActions(actions);
}
