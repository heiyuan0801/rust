// 职责: 基于官方 shadcn AlertDialog 封装可复用确认弹窗（用于删除确认与手动付费探测二次确认）。
// 关联文件:
//   frontend/src/components/ui/alert-dialog.tsx
//   frontend/src/pages/upstreams-page.tsx
//   frontend/src/pages/groups-page.tsx
//   frontend/src/pages/keys-page.tsx

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';

interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  isPending?: boolean;
  onConfirm: () => void;
  testId?: string;
  confirmTestId?: string;
  cancelTestId?: string;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = '确认删除',
  cancelLabel = '取消',
  destructive = true,
  isPending = false,
  onConfirm,
  testId = 'confirm-dialog',
  confirmTestId = 'confirm-ok-btn',
  cancelTestId = 'confirm-cancel-btn',
}: ConfirmDialogProps) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        data-testid={testId}
        className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-md"
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription
            data-testid="confirm-dialog-message"
            className="text-left leading-relaxed [overflow-wrap:anywhere]"
          >
            {description}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isPending} data-testid={cancelTestId}>
            {cancelLabel}
          </AlertDialogCancel>
          <AlertDialogAction
            variant={destructive ? 'destructive' : 'default'}
            disabled={isPending}
            data-testid={confirmTestId}
            onClick={(e) => {
              e.preventDefault();
              onConfirm();
            }}
          >
            {isPending ? '处理中…' : confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
