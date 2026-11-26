export type HistoryRecallMode = "search" | "recent";
/** Recognize explicit recall from the current user input. Quoted tool/skill text cannot set this flag. */
export function historyRecallIntent(input: string): HistoryRecallMode | undefined {
  if (
    /(?:不|不要|不用|别|无需).{0,8}(?:回忆|回顾|查|查找|搜索|参考|翻看).{0,8}(?:历史|以前|之前|上次|聊天|对话)/u.test(
      input,
    )
  )
    return;
  const explicit =
    /(?:回忆|回顾|翻看).{0,24}(?:之前|以前|过去|上次|最近|历史|聊|对话)|(?:查|找|搜索).{0,24}(?:之前|以前|过去|上次|历史|聊天记录)|(?:以前|之前|上次|最近|前几天).{0,24}(?:聊|说|提到|提过|推荐|讨论|谈).{0,30}(?:什么|哪些|哪[道个些]|吗|？|\?)/u.test(
      input,
    );
  if (!explicit) return;
  return /(?:最近|之前|以前|上次).{0,8}(?:聊|说|谈|讨论).{0,4}(?:什么|哪些)(?:话题|事情|内容)?(?:[？?吗呢啊，,。；;\s]|$)/u.test(
    input,
  )
    ? "recent"
    : "search";
}
