import type { RoutingTask } from "./types.ts";
import { explicitMode, peopleCount, shortReply, placeChoicePhrase } from "./language.ts";
export function taskMatches(input: string, task: RoutingTask): boolean {
  if (task.workflowId === "meal-planning")
    return peopleCount(input) !== undefined || (/过敏|忌口|不吃/u.test(input) && shortReply(input));
  if (task.workflowId === "trip-planning" || task.choiceResult) {
    const phrase = placeChoicePhrase(input);
    if (
      phrase.length >= 2 &&
      task.candidates?.some((name) => input.includes(name) || name.includes(phrase))
    )
      return true;
    return (
      shortReply(input) &&
      (/校区|创新港|(?:起点|终点|出发地|目的地).{0,5}(?:是|改|用)|从.{1,40}(?:出发|到)|^(?:坐|乘坐|按|选择)?(?:地铁|公交|步行|走路|驾车|开车)/u.test(
        input,
      ) ||
        Boolean(explicitMode(input)))
    );
  }
  return false;
}
