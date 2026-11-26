import type { ConversationRoutingContext, RoutingContext } from "./types.ts";
import { requestsAction } from "./language.ts";

/** A correction about the preceding exchange, not a request to define the word “meaning”. */
export function isConversationRepair(input: string): boolean {
  return /(?:现在|这下|这样).{0,8}(?:知道|明白|懂|理解).{0,8}(?:我|意思)|(?:你|您).{0,6}(?:明白|理解).{0,8}(?:意思|说的)|我(?:是|就)这个意思/u.test(
    input,
  );
}

/** Only dependent requests need an extra bounded read of the current saved conversation. */
const initialTravelRecall = (input: string) =>
  /(?:最开始|一开始|最初|最早).{0,18}(?:说|提|想|要).{0,12}(?:去哪|去哪里|去哪儿|目的地)|(?:最开始|最初|一开始).{0,10}(?:目的地|终点).{0,8}(?:哪里|哪儿|什么)/u.test(
    input,
  );

export function needsConversationContext(input: string): boolean {
  return (
    initialTravelRecall(input) ||
    isConversationRepair(input) ||
    /附近|周边|那边|那里|刚才|刚查|上条|这条|这份|这个|这些|那份|那道|这道|换成|调整|改一下|继续|目的地|终点|起点|出发|返回|回到|回去|回来了|忘记|忘了|餐厅|饭店|餐馆|没告诉|让你.{0,12}(?:查|找)|(?:我|不是).{0,8}之前.{0,25}(?:说|告诉)/u.test(
      input,
    ) ||
    (input.length <= 40 && requestsAction(input, /推荐|查查|查吧|找找|找吧|看看/u))
  );
}

/** Only the final assistant response in each completed pair; no intermediate tool commentary. */
export function recentConversationMessages(
  messages: readonly { role: string; content: string | null; toolCalls?: unknown }[],
): NonNullable<ConversationRoutingContext["recentMessages"]> {
  const result: { role: "user" | "assistant"; content: string }[] = [];
  let user: string | undefined, answer: string | undefined;
  const flush = () => {
    if (user !== undefined && answer !== undefined)
      result.push({ role: "user", content: user }, { role: "assistant", content: answer });
  };
  for (const message of messages) {
    if (message.role === "user") {
      flush();
      user = message.content ?? "";
      answer = undefined;
    } else if (message.role === "assistant")
      answer = message.toolCalls ? undefined : (message.content ?? undefined);
  }
  flush();
  return result.slice(-6).map((m) => ({
    ...m,
    content: m.role === "assistant" ? m.content.slice(-360) : m.content.slice(0, 240),
  }));
}

function locationFocus(
  route: ConversationRoutingContext["route"],
  inputs: readonly string[],
): ConversationRoutingContext["locationFocus"] {
  if (!route) return;
  let focus: ConversationRoutingContext["locationFocus"];
  for (const input of inputs) {
    const set = (endpoint: NonNullable<typeof focus>["endpoint"]) => {
      focus = { endpoint, evidence: input.slice(0, 240) };
    };
    if (
      /(?:返回|回到|回去|回了).{0,16}(?:起点|出发(?:地|点|的地方))/u.test(input) &&
      !/不(?:是|要|用|回)|没(?:有)?回|如果|假如/u.test(input)
    ) {
      set("origin");
      continue;
    }
    const mentions = (name: string) => {
      const short = name.replace(/(?:地铁站|地铁|站|校区|[A-Z]口).*$/u, "");
      return input.includes(name) || (short.length >= 2 && input.includes(short));
    };
    const origin = mentions(route.origin.name),
      destination = mentions(route.destination.name);
    if (origin !== destination && !/不在|不是|不要|不用|没去|如果|假如|翻译|什么意思/u.test(input))
      set(origin ? "origin" : "destination");
    else if (
      /(?:已经|刚|我).{0,5}(?:返回了|回来了|回去了|回家了)|(?:我|现在).{0,5}(?:回到|到了|在).{1,30}/u.test(
        input,
      ) &&
      !/没(?:有)?回|不(?:想|打算)?回|不在|如果|假如|翻译|哪里|哪儿|什么地方|知道|记得|[吗？?]/u.test(
        input,
      )
    )
      set("unknown");
  }
  return focus;
}

export function projectConversationContext(
  value?: ConversationRoutingContext,
  currentInput?: string,
): ConversationRoutingContext | undefined {
  if (!value) return;
  const recentUserInputs = value.recentUserInputs.slice(-4).map((s) => s.slice(0, 240));
  const place = (p: NonNullable<ConversationRoutingContext["route"]>["origin"]) => ({
    name: p.name.slice(0, 100),
    coordinates: p.coordinates.slice(0, 60),
    ...(p.city ? { city: p.city.slice(0, 60) } : {}),
  });
  const focus =
    locationFocus(value.route, [...recentUserInputs, ...(currentInput ? [currentInput] : [])]) ??
    (value.route && value.locationFocus
      ? {
          endpoint: value.locationFocus.endpoint,
          evidence: value.locationFocus.evidence.slice(0, 240),
        }
      : undefined);
  const result: ConversationRoutingContext = {
    recentUserInputs,
    ...(value.recentMessages?.length
      ? {
          recentMessages: value.recentMessages.slice(-6).map((m) => ({
            role: m.role,
            content: m.role === "assistant" ? m.content.slice(-360) : m.content.slice(0, 240),
          })),
        }
      : {}),
    ...(focus ? { locationFocus: focus } : {}),
    ...(value.results?.length
      ? {
          results: value.results.slice(0, 6).map((r) => ({
            ref: r.ref.slice(0, 160),
            kind: r.kind.slice(0, 40),
            title: r.title.slice(0, 100),
            ...(r.toolName ? { toolName: r.toolName.slice(0, 128) } : {}),
            ...(r.createdAt ? { createdAt: r.createdAt.slice(0, 40) } : {}),
          })),
        }
      : {}),
    ...(value.lookupRequest?.intent === "travel.place.around"
      ? {
          lookupRequest: {
            intent: "travel.place.around" as const,
            input: value.lookupRequest.input.slice(0, 240),
          },
        }
      : {}),
    ...(value.route
      ? {
          route: {
            ref: value.route.ref.slice(0, 160),
            origin: place(value.route.origin),
            destination: place(value.route.destination),
          },
        }
      : {}),
  };
  // Leave headroom under the per-field memory limit; retain the latest question and place evidence.
  const oversized = () => JSON.stringify(result).length > 5500;
  while (oversized() && (result.recentMessages?.length ?? 0) > 2)
    result.recentMessages = result.recentMessages!.slice(2);
  while (oversized() && (result.results?.length ?? 0) > 1)
    result.results = result.results!.slice(0, -1);
  while (oversized() && result.recentUserInputs.length > 1)
    result.recentUserInputs = result.recentUserInputs.slice(1);
  return result;
}

export function isResultInspection(input: string): boolean {
  return (
    /刚才|刚查|上条|这条|这份|这个|这些|那份|已有|已生成/u.test(input) &&
    /展开|查看|读|看看|哪些|多少|什么|详细|详情|具体|做法|用料|清单|单位|来源/u.test(input) &&
    !/重新|刷新|现在|此刻|实时|换成|替换|附近|周边|保存|删除|记住|添加|翻译|改写|什么意思/u.test(
      input,
    )
  );
}

/** Select by explicit kind/name; an ambiguous generic pointer is left to the Agent. */
export function selectConversationResult(
  input: string,
  results: NonNullable<ConversationRoutingContext["results"]>,
) {
  if (!isResultInspection(input)) return;
  const kind = /菜单|购物清单|三餐/u.test(input)
    ? "menu"
    : /菜谱|这道菜|做法|用料/u.test(input)
      ? "recipes"
      : /营养|蛋白质|FDC|单位/u.test(input)
        ? "nutrition"
        : /路线|换乘|步行|距离/u.test(input)
          ? "route"
          : undefined;
  if (kind) return results.find((r) => r.kind === kind);
  if (/天气|温度|下雨/u.test(input)) return results.find((r) => r.toolName?.includes("weather"));
  if (/餐厅|饭店|餐馆/u.test(input))
    return results.find((r) => r.toolName?.includes("around_search"));
  return results.length === 1 ? results[0] : undefined;
}

/** Checking what was said about this trip does not authorize searching other conversations. */
export function isLocalTravelRecall(
  input: string,
  conversation?: ConversationRoutingContext,
): boolean {
  return (
    !/历史|以前|上次|上个|前几天|其他会话|另一.{0,4}对话/u.test(input) &&
    (initialTravelRecall(input) ||
      (Boolean(conversation?.route || conversation?.results?.length) &&
        (/(?:刚才|这次|这一趟).{0,30}(?:去哪|去哪里|目的地|说|告诉)|(?:我|不是).{0,10}之前.{0,25}(?:说|告诉).{0,25}(?:去哪|去哪里|目的地)|(?:目的地|去哪里).{0,15}(?:说过|告诉过)/u.test(
          input,
        ) ||
          (Boolean(conversation?.route) &&
            /返回|回到|出发的地方|忘记了?吗|忘了吗|记得/u.test(input) &&
            !requestsAction(input, /查|找|推荐|规划|保存|删除|记住|翻译/u)))))
  );
}

export function isNearbyRequest(input: string): boolean {
  return (
    /附近|周边|那边|那里/u.test(input) &&
    requestsAction(input, /查|找|看|推荐|有没有|有什么|什么|哪些/u) &&
    !/(?:不|不要|不用|别).{0,5}(?:查|找|推荐)/u.test(input)
  );
}

function isLookupRepair(input: string): boolean {
  return (
    requestsAction(input, /查|找|推荐/u) &&
    /不知道|没告诉|让你|帮我|帮忙|不是/u.test(input) &&
    !/路线|天气|菜谱|食谱|日历|日程|计划|备忘|血压|血糖|营养|保存|删除|记住/u.test(input)
  );
}

function isShortReadRequest(input: string): boolean {
  return /^(?:那(?:就)?|好[的啊]?[,，]?|可以[,，]?|请|帮我|你)?(?:帮我)?(?:推荐|查|找|搜)(?:一[下些]|找|查|几家|几个|餐厅|饭店|吧|啊|呀|呢|。|！|!|\s)*$/u.test(
    input,
  );
}

function nearbyOffer(last?: { role: string; content: string }): string | undefined {
  if (
    last?.role === "assistant" &&
    /要我|要不要|需要|想找|想查|帮您|可以/u.test(last.content) &&
    /(?:附近|周边).{0,25}(?:餐厅|饭店|餐馆)|(?:餐厅|饭店|餐馆).{0,20}(?:推荐|查|找)/u.test(
      last.content,
    )
  )
    return last.content.slice(-240);
}

/** Repair a missed read-only offer, stopping at any unrelated user request. */
function acceptsNearbyOffer(context: RoutingContext): string | undefined {
  const short = isShortReadRequest(context.input);
  if (!short && !isConversationRepair(context.input)) return;
  const messages = context.conversation?.recentMessages ?? [];
  const direct = short ? nearbyOffer(messages.at(-1)) : undefined;
  if (direct) return direct;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "user" || isConversationRepair(message.content)) continue;
    if (isNearbyRequest(message.content)) return message.content;
    return isShortReadRequest(message.content) ? nearbyOffer(messages[i - 1]) : undefined;
  }
}

/** Resolve a short repair only against the latest substantive request, not an arbitrary old topic. */
export function nearbyContinuation(context: RoutingContext): string | undefined {
  if (isResultInspection(context.input)) return;
  if (isNearbyRequest(context.input)) return context.input;
  const accepted = acceptsNearbyOffer(context);
  if (accepted) return accepted;
  if (
    context.conversation?.route &&
    /餐厅|饭店|餐馆/u.test(context.input) &&
    requestsAction(context.input, /查|找|推荐|有什么|哪些/u) &&
    !/保存|删除|记住|不(?:用|要).{0,6}(?:查|找|推荐)/u.test(context.input)
  )
    return context.input;
  if (!context.conversation?.route || !isLookupRepair(context.input)) return;
  for (const previous of [...context.conversation.recentUserInputs].reverse()) {
    if (isLocalTravelRecall(previous, context.conversation)) continue;
    if (
      isLookupRepair(previous) &&
      /不知道|没告诉|让你|^(?:请)?帮我(?:查找|找找)[啊吧。！!\s]*$/u.test(previous)
    )
      continue;
    return isNearbyRequest(previous) ? previous : undefined;
  }
}
