/** Only literal, user-confirmed restrictions; dislikes never become an allergy diagnosis. */
export function foodRestrictions(text: string): { allergies: string[]; avoidItems: string[] } {
  const explicit = /^(过敏|忌口)[：:]\s*([^。！？!?;；\n]+)$/u.exec(text.trim());
  const avoid =
    /^(?:(?:我|以后|今后|做菜时|做饭时|做菜|做饭|请|都)[，,\s]*)*(?:不吃|不要放|不放|别放)\s*([^。！？!?;；\n]+)$/u.exec(
      text.trim(),
    );
  const items = (explicit?.[2] ?? avoid?.[1] ?? "")
    .split(/[,，、和]/u)
    .map((s) => s.trim())
    .filter(Boolean);
  return explicit?.[1] === "过敏"
    ? { allergies: items, avoidItems: [] }
    : { allergies: [], avoidItems: items };
}
