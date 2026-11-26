/** Normalize only for matching. Execution arguments always keep the original user input. */
export function matchingText(input: string): string {
  return input
    .normalize("NFKC")
    .replace(/一到食谱/gu, "一道食谱")
    .trim();
}
export function quotedRequest(text: string): boolean {
  return (
    /(?:翻译|词性|词义|这句话.{0,5}(?:意思|通顺)|解释.{0,8}(?:词|句)|改写.{0,15}(?:客气|句子)|不要执行这句话|(?:小说|作文|示例|人物).{0,35}(?:说|写|语气|解释|改写)|(?:是什么|什么意思|有什么区别|怎么说|怎么工作|一年有四季|一米等于)|^(?:什么是|为什么|给我解释|给我讲讲))/u.test(
      text,
    ) && !/(?:再|另外|顺便).{0,8}(?:帮我|请).{0,8}(?:查|保存|添加|记录)/u.test(text)
  );
}
/** Scope negation to the named action; a negative diet item is not a negative tool request. */
export function requestsAction(text: string, action: RegExp): boolean {
  return text.split(/[，,。！？!?；;\n]/u).some((clause) => {
    const clean = clause.replace(/不是(?:不|不要|不用)([^，,；;。]+)/gu, "$1");
    for (const match of clean.matchAll(
      new RegExp(action.source, action.flags.includes("g") ? action.flags : action.flags + "g"),
    )) {
      const prefix = clean.slice(Math.max(0, match.index! - 10), match.index);
      if (
        !/(?:不|不要|不用|无需|不必|别|不想|不是|不是要|没有要求|未要求)(?:帮我|你|我)?(?:再|去|进行|自动|长期|个人|任何|创建|新增|查|重新)?\s*$/u.test(
          prefix,
        ) &&
        !/(?:已经|已|曾经|以前).{0,3}$/u.test(prefix)
      )
        return true;
    }
    return false;
  });
}
export function datePhrase(text: string): string | undefined {
  return /(?:下下周|下周|[本这]周)[一二三四五六日天]|今天|昨天|前天|明天|大后天|后天|\d{4}-\d{2}-\d{2}|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]/u.exec(
    text,
  )?.[0];
}
export function timePhrase(text: string): string | undefined {
  return /(?:凌晨|早上|上午|中午|下午|晚上)?\s*(?:\d{1,2}:[0-5]\d|[零一二两三四五六七八九十\d]{1,3}[点时](?:半|[零一二三四五六七八九十\d]{1,3}分?)?)(?:钟)?/u
    .exec(text)?.[0]
    ?.trim();
}
export function peopleCount(text: string): number | undefined {
  const m = /([一二两三四五六七八九十\d]+)\s*(?:个)?人|([一二两三四五六七八九十\d]+)人份/u.exec(
    text,
  );
  if (!m) return;
  const raw = m[1] ?? m[2]!,
    n =
      Number(raw) ||
      (
        { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 } as Record<
          string,
          number
        >
      )[raw];
  return n && n <= 10 ? n : undefined;
}
export function metric(text: string): string | undefined {
  return text.includes("血压")
    ? "blood_pressure"
    : text.includes("血糖")
      ? "blood_glucose"
      : /体重|称重|称了|公斤|千克/u.test(text)
        ? "weight"
        : /睡眠|睡了/u.test(text)
          ? "sleep"
          : /运动|散步|步行|走了/u.test(text)
            ? "activity"
            : undefined;
}
export function explicitMode(text: string): "transit" | "walking" | "driving" | undefined {
  return /公交|地铁|公共交通/u.test(text)
    ? "transit"
    : /步行|走路|走到/u.test(text)
      ? "walking"
      : /驾车|开车|自驾/u.test(text)
        ? "driving"
        : undefined;
}
export function shortReply(text: string): boolean {
  return text.length <= 50 && !/[。；;].+[。；;]/u.test(text);
}
export function placeChoicePhrase(input: string): string {
  return input
    .trim()
    .replace(/^(?:我选(?:择)?|我(?:想|要)?去|就去|去|选择)\s*/u, "")
    .replace(/(?:就可以|就行|即可|吧)?[。！!\s]*$/u, "");
}
