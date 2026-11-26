/** Only recognize explicit route syntax; unrelated notes/reminders stay with the main Agent. */
export function isTripContinuation(input: string): boolean {
  if (/备忘|日记|记住|记一下|提醒|菜谱|菜单|营养|天气|聊一聊/u.test(input)) return false;
  if (
    /^(?:步行|走路|公交|地铁|公交或地铁|地铁或者公交|开车|驾车|自驾)[。！!]?$/u.test(input.trim())
  )
    return true;
  if (
    /^(?:今天|明天|后天|大后天|(?:[本这下]周)[一二三四五六日天])(?:凌晨|早上|上午|中午|下午|晚上)?[零一二两三四五六七八九十\d:点时分半钟\s]*[。！!]?$/u.test(
      input.trim(),
    )
  )
    return true;
  if (
    /^(?:(?:我选|我(?:想|要)?去|就去|选择|去)\s*)?[^，。！？?!]{1,40}(?:校区|创新港|[东南西北]门)[。！!]?$/u.test(
      input.trim(),
    )
  )
    return true;
  return /从.{1,120}(?:到|出发)|(?:起点|终点|目的地|出发地).{0,5}(?:是|改|换)|(?:坐|乘).{0,8}(?:地铁|公交)|交通方式|(?:我选|我要去).{0,30}校区/u.test(
    input,
  );
}
export function explicitRoute(input: string) {
  const m = /从\s*([^，。；,;]{1,100}?)\s*(?:到|去)\s*([^，。；,;]{1,100})/u.exec(input);
  if (!m) return undefined;
  const mode: "transit" | "walking" | "driving" | "" = /地铁|公交|公共交通/u.test(input)
    ? "transit"
    : /步行|走路/u.test(input)
      ? "walking"
      : /开车|驾车|自驾/u.test(input)
        ? "driving"
        : "";
  if (!mode) return undefined;
  return {
    origin: m[1]!.trim().replace(/出发$/u, ""),
    destination: m[2]!
      .trim()
      .replace(/(?:坐|乘坐|乘|选择)?(?:地铁|公交|公共交通|步行|走路|开车|驾车|自驾).*$/u, "")
      .trim(),
    city: "",
    mode,
    dateExpression:
      /(?:下下周|下周|[本这]周)[一二三四五六日天]|今天|明天|大后天|后天|\d{4}-\d{2}-\d{2}|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]/u.exec(
        input,
      )?.[0] ?? "",
    time:
      /(?:凌晨|早上|上午|中午|下午|晚上)?\s*(?:\d{1,2}:[0-5]\d|[零一二两三四五六七八九十\d]{1,3}[点时](?:半|[零一二三四五六七八九十\d]{1,3}分?)?)(?:钟)?/u
        .exec(input)?.[0]
        ?.trim() ?? "",
  };
}
