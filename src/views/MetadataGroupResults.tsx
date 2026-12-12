import type { MetadataGroupSummary, MetadataSelectionGroup } from "../models/metadataSession";
import type { Text } from "./sessionWorkspaceText";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export function MetadataGroupResults({ summary, groups = [], truncated, onLocate, text }: {
  summary?: MetadataGroupSummary;
  groups?: MetadataSelectionGroup[];
  truncated?: boolean;
  onLocate: (group: MetadataSelectionGroup) => void;
  text: Text;
}) {
  if (!summary) return null;
  const reasons: Record<string, string> = {
    no_current_members: text("当前输入没有该组成员", "No members in current input", "Sin miembros en la entrada actual", "現在の入力にメンバーがありません"),
    no_valid_dates: text("没有有效拍摄日期", "No valid capture dates", "Sin fechas de captura válidas", "有効な撮影日がありません"),
    single_phase_excluded: text("只有一个拍摄时期，无法配对", "Only one capture period", "Solo hay un periodo de captura", "撮影時期が 1 つのみです"),
    no_eligible_pair: text("没有满足日期和距离条件的配对", "No pair meets the date and distance conditions", "Ningún par cumple las condiciones de fecha y distancia", "日付と距離の条件を満たすペアがありません"),
    missing_selection_coordinates: text("缺少距离选择所需的坐标", "Coordinates required for distance selection are missing", "Faltan las coordenadas necesarias para seleccionar por distancia", "距離による選択に必要な座標がありません"),
  };
  const counts: [keyof MetadataGroupSummary, string][] = [
    ["groupCount", text("分组数量", "Groups", "Grupos", "グループ数")],
    ["selectedGroupCount", text("有选择结果的分组", "Groups with selections", "Grupos con selección", "選択のあるグループ")],
    ["selectedImageCount", text("选中图片数量", "Selected images", "Imágenes seleccionadas", "選択画像数")],
    ["missingDateCount", text("缺少有效日期的记录", "Records without valid dates", "Registros sin fecha válida", "有効な日付のない記録")],
    ["unpairedGroupCount", text("未配对分组", "Unpaired groups", "Grupos sin par", "ペアのないグループ")],
    ["acceptedPairCount", text("有效图片配对", "Accepted pairs", "Pares aceptados", "有効な画像ペア")],
  ];
  return <div className="metadata-group-results">
    <div className="session-actions">{counts.map(([key, label]) => <span key={key}>{label}: {summary[key] ?? 0}</span>)}</div>
    <div className="session-table"><Table>
      <TableCaption className="sr-only">{text("分组选择结果", "Group selection results", "Resultados de selección por grupo", "グループ選択結果")}</TableCaption>
      <TableHeader><TableRow>
        <TableHead scope="col">{text("分组", "Group", "Grupo", "グループ")}</TableHead>
        <TableHead scope="col">{text("选中图片", "Selected images", "Imágenes seleccionadas", "選択画像")}</TableHead>
        <TableHead scope="col">{text("选择说明", "Selection details", "Detalles de selección", "選択の説明")}</TableHead>
        <TableHead scope="col">{text("地图", "Map", "Mapa", "地図")}</TableHead>
      </TableRow></TableHeader>
      <TableBody>{groups.map((group) => <TableRow key={group.groupId}>
        <TableCell>{group.groupId}</TableCell><TableCell>{group.selectedIds.join(", ") || "—"}</TableCell>
        <TableCell>{group.reasons.map((reason) => reasons[reason] ?? reason).join(" · ") || (group.selectedIds.length ? text("已选择", "Selected", "Seleccionado", "選択済み") : text("没有符合条件的图片", "No eligible images", "Sin imágenes elegibles", "条件に合う画像がありません"))}</TableCell>
        <TableCell><Button variant="outline" size="sm" disabled={!group.center && !group.members.some((member) => member.coordinates)} onClick={() => onLocate(group)}>{text("查看分组", "View group", "Ver grupo", "グループを表示")}</Button></TableCell>
      </TableRow>)}</TableBody>
    </Table></div>
    {truncated && <p className="session-description">{text("页面显示部分分组。执行并保存结果后，可在结果目录的 groups.json 查看完整记录。", "The page shows a subset of groups. After saving a result, its groups.json contains the complete selection records.", "La página muestra parte de los grupos. Tras guardar un resultado, su groups.json contiene todos los registros de selección.", "一部のグループを表示しています。結果を保存すると groups.json に全選択記録が含まれます。")}</p>}
  </div>;
}
