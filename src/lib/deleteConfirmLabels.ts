import type { DeleteButtonLabels } from "@/components/ui/delete-button";

type Text = (zh: string, en: string, es: string, ja: string) => string;

/** Localized confirm, cancel and announcement labels for an in-place DeleteButton. */
export function deleteConfirmLabels(text: Text): Omit<DeleteButtonLabels, "delete"> {
  return {
    confirm: text("确认移除", "Confirm removal", "Confirmar", "削除する"),
    cancel: text("取消", "Cancel", "Cancelar", "キャンセル"),
    deleted: text("已移除", "Removed", "Eliminado", "削除しました"),
    kept: text("已保留", "Kept", "Conservado", "残しました"),
  };
}
