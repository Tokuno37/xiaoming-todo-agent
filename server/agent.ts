import { getModelClient, model } from "./model.ts";
import type { createJsonTaskStore } from "./task-store.ts";
export type { ChatMessage } from "../shared/chat.ts";
import type { ChatMessage } from "../shared/chat.ts";
type StoredTask = ReturnType<ReturnType<typeof createJsonTaskStore>["list"]>[number];

const priorityOrder = { 高: 0, 中: 1, 低: 2 };
const effortOrder = { 大: 0, 中: 1, 小: 2 };

function urgencyRank(dueDate: string | undefined, today: string, tomorrow: string): number {
  if (dueDate && dueDate < today) return 0;
  if (dueDate === today) return 1;
  if (dueDate === tomorrow) return 2;
  return 3;
}

function recommendTaskOrder(tasks: StoredTask[], today: string, tomorrow: string): StoredTask[] {
  return tasks.filter((task) => !task.done).sort((a, b) => {
    const urgency = urgencyRank(a.dueDate, today, tomorrow)
      - urgencyRank(b.dueDate, today, tomorrow);
    const priority = (a.priority ? priorityOrder[a.priority] : 3)
      - (b.priority ? priorityOrder[b.priority] : 3);
    const date = (a.dueDate ?? "9999-12-31").localeCompare(b.dueDate ?? "9999-12-31");
    const effort = (a.effort ? effortOrder[a.effort] : 3)
      - (b.effort ? effortOrder[b.effort] : 3);

    return urgency || priority || date || effort;
  });
}
// 从这里开始实现智能体。messages 包含本轮对话历史，最后一条是最新的用户消息。
export function createReply(tasks: ReturnType<typeof createJsonTaskStore>) {
  let draftOrder: string[] = [];
  return async function reply(messages: ChatMessage[]): Promise<string> {
    const taskTitles = tasks.list().map((task) => task.title);
    const dateFormatter = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const now = new Date();
    const today = dateFormatter.format(now);
    const tomorrow = dateFormatter.format(new Date(now.getTime() + 86_400_000));
    const result = await getModelClient().chat.completions.create({
      model,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: [
            "你是小明待办助手。根据对话历史判断用户最新一条消息的意图。",
            `北京时间今天是 ${today}，明天是 ${tomorrow}。`,
            '用户明确要求新增待办时，返回 JSON：{"action":"create","title":"任务标题","dueDate":null}。用户明确指定到期日时，把 dueDate 改为 YYYY-MM-DD 日期字符串，标题只保留任务本身。',
            '用户问「今天有哪些任务到期」时，返回 JSON：{"action":"due_today"}。',
            "标题只保留要做的事情，去掉「帮我记一下」等指令用语。",
            '如果没说要记什么，返回 JSON：{"action":"clarify"}。',
            '用户问「我有哪些任务」「我现在有哪些任务」「再给我看看清单」等，表示想查看当前任务，返回 JSON：{"action":"list"}。',
            '用户表示某项任务已经做完时，返回 JSON：{"action":"complete","title":"任务完整标题"}。',
            '从当前标题中选择用户明确指向的一项。「牛奶买好了」优先匹配「买牛奶」；如果无法确定，返回 JSON：{"action":"complete","title":null}。',
            `当前任务标题（仅供匹配）：${JSON.stringify(taskTitles)}`,
            '用户明确要求删除某项任务时，返回 JSON：{"action":"delete","title":"任务完整标题"}。',
            '仅从当前任务标题中选择用户明确指向的一项。无法确定时，返回 JSON：{"action":"delete","title":null}。',
            '用户请你安排任务顺序、且没有说明是否使用推荐时，返回 JSON：{"action":"ask_plan_mode"}。',
            '用户明确说开启推荐、请你推荐任务顺序，或在被问是否开启推荐后回答「开启」时，返回 JSON：{"action":"recommend_order"}。',
            '用户说「不开启推荐」且还没指定顺序时，返回 JSON：{"action":"ask_manual_order"}。',
            '用户直接指定执行顺序时，按用户给出的先后返回 JSON：{"action":"manual_order","titles":["第一个任务的完整标题","第二个任务的完整标题"]}。不要补入用户未提到的任务。',
            '用户要求把一项任务放到另一项前面时，返回 JSON：{"action":"move_before","title":"要移动的任务完整标题","beforeTitle":"目标任务完整标题"}。只识别本轮用户要求的移动。',
            '仅当用户最新一条消息明确确认保存当前顺序时，例如「确认这个顺序」或「按这个顺序保存」，返回 JSON：{"action":"confirm_plan"}。',
            '其他请求返回 JSON：{"action":"none"}。',
          ].join("\n"),
        },
        ...messages,
      ],
    });

    const content = result.choices[0]?.message?.content;
    if (!content) return "小明暂时没有收到模型回复，请再试一次。";

    let action: unknown;
    try {
      action = JSON.parse(content);
    } catch {
      return "小明暂时没能识别这条指令，请换个说法试试。";
    }

    if (typeof action !== "object" || action === null || !("action" in action)) {
      return "小明暂时没能识别这条指令，请换个说法试试。";
    }

    if (action.action === "clarify") return "你想记下什么待办？";
        if (action.action === "ask_plan_mode") {
      return "要开启优先级推荐吗？你可以说「开启推荐」，也可以直接告诉我想先做哪些任务。";
    }

    if (action.action === "recommend_order") {
      const recommended = recommendTaskOrder(tasks.list(), today, tomorrow);

      if (recommended.length === 0) {
        return "目前没有未完成的任务可以安排。";
      }
      draftOrder = recommended.map((task) => task.id);
      const lines = recommended.map((task, index) => {
        const details = [
          task.dueDate ? `到期：${task.dueDate}` : "",
          task.priority ? `优先级：${task.priority}` : "",
          task.effort ? `工作量：${task.effort}` : "",
        ].filter(Boolean);

        const suffix = details.length ? `（${details.join("，")}）` : "";
        return `${index + 1}. ${task.title}${suffix}`;
      });

      return ["推荐完成顺序（预览）", ...lines].join("\n");
    }
    if (action.action === "ask_manual_order") {
      return "好，按你的顺序排。你可以说「先取快递，再交作业」。";
    }

    if (action.action === "manual_order" || action.action === "move_before") {
      const pending = tasks.list().filter((task) => !task.done);
      const pendingById = new Map(pending.map((task) => [task.id, task]));

      // Resolve a title only when it identifies exactly one pending task.
      function findTaskId(title: unknown): string | undefined {
        if (typeof title !== "string") return undefined;
        const matches = pending.filter((task) => task.title === title.trim());
        return matches.length === 1 ? matches[0]?.id : undefined;
      }

      if (action.action === "manual_order") {
        if (!("titles" in action) || !Array.isArray(action.titles) || !action.titles.length) {
          return "请告诉我想先做哪些任务。";
        }

        const selected = new Set<string>();
        for (const title of action.titles) {
          const id = findTaskId(title);
          if (!id || selected.has(id)) {
            return "有任务找不到、同名或重复出现，请核对待办标题后再试。";
          }
          selected.add(id);
        }

        // Append pending tasks the user did not mention.
        draftOrder = [
          ...selected,
          ...pending.filter((task) => !selected.has(task.id)).map((task) => task.id),
        ];
      } else {
        if (!draftOrder.length) {
          return "请先生成一份推荐顺序，或告诉我想先做哪些任务。";
        }

        if (
          draftOrder.length !== pending.length ||
          draftOrder.some((id) => !pendingById.has(id))
        ) {
          return "待办清单有变化，请重新生成推荐或指定顺序。";
        }

        const id = findTaskId("title" in action ? action.title : undefined);
        const beforeId = findTaskId("beforeTitle" in action ? action.beforeTitle : undefined);
        if (!id || !beforeId || id === beforeId) {
          return "请告诉我要移动的任务和目标任务的完整标题，两项需要不同。";
        }

        const reordered = draftOrder.filter((item) => item !== id);
        reordered.splice(reordered.indexOf(beforeId), 0, id);
        draftOrder = reordered;
      }

      const lines = draftOrder.map(
        (id, index) => `${index + 1}. ${pendingById.get(id)?.title}`,
      );

      return [
        "你的完成顺序（草稿）",
        ...lines,
        "",
        "还可以继续调整，例如「把取快递放到交作业前面」。",
      ].join("\n");
    }
    if (action.action === "confirm_plan") {
      if (draftOrder.length === 0) {
        return "目前没有可确认的草稿。请先生成推荐或手动指定顺序。";
      }

      if (!tasks.savePlan(draftOrder)) {
        return "待办清单有变化，请重新生成推荐或手动排序后再确认。";
      }

      draftOrder = [];
      return "已保存最终顺序。你可以问「我有哪些任务？」查看。";
    }
    if (action.action === "due_today") {
      const dueTasks = tasks.list().filter((task) => task.dueDate === today && !task.done);

      if (dueTasks.length === 0) {
        return `今天（${today}）没有尚未完成的到期任务。`;
      }

      return [
        `今天（${today}）到期的待办（${dueTasks.length}）`,
        ...dueTasks.map((task) => `- ${task.title}`),
      ].join("\n");
    }
    if (action.action === "list") {
      const currentTasks = tasks.list();

      if (currentTasks.length === 0) {
        return "你的任务清单是空的。可以说「帮我记一下买牛奶」来添加任务。";
      }

      const pendingTasks = currentTasks
        .filter((task) => !task.done)
        .sort(
          (a, b) =>
            (a.planOrder ?? Number.MAX_SAFE_INTEGER) -
            (b.planOrder ?? Number.MAX_SAFE_INTEGER),
        );
      const completedTasks = currentTasks.filter((task) => task.done);

      return [
        `待办（${pendingTasks.length}）`,
        ...pendingTasks.map((task) => `- ${task.title}`),
        "",
        `已完成（${completedTasks.length}）`,
        ...completedTasks.map((task) => `- ${task.title}`),
      ].join("\n");
    }
    if (action.action === "complete" || action.action === "delete") {
      if (!("title" in action) || typeof action.title !== "string") {
        return "你指的是哪些任务？请告诉我完整的标题。";
      }

      const title = action.title.trim();
      const matches = tasks.list().filter((task) => task.title === title);

      if (matches.length === 0) {
        return `清单里没有找到「${title}」。你可以先问我「我有哪些任务？」`;
      }

      if (matches.length > 1) {
        return `清单中有多条同名任务「${title}」，请先区分这些任务。`;
      }

      const [task] = matches;
      if (action.action === "delete") {
        const removed = tasks.remove(task.id);
        if (!removed) {
          return `清单里没有找到「${task.title}」。`;
        }
        return `已删除任务「${task.title}」。`;
      }
      if (task.done) {
        return `「${task.title}」已经是已完成状态。`;
      }

      tasks.update(task.id, { done: true });
      return `已将「${task.title}」标记为已完成。`;
    }
    if (action.action !== "create") {
      return "我现在可以帮你添加待办。你可以说「帮我记一下买牛奶」。";
    }

    if (!("title" in action) || typeof action.title !== "string" || !action.title.trim()) {
      return "你想记下什么待办？";
    }

    const dueDate = "dueDate" in action ? action.dueDate : undefined;

    if (dueDate !== null && dueDate !== undefined) {
      if (typeof dueDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
        return "请告诉我具体的到期日，例如 2026-11-28。";
      }

      const date = new Date(`${dueDate}T00:00:00Z`);
      if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== dueDate) {
        return "这个到期日不存在，请再确认一下日期。";
      }
    }

    const task = tasks.create(action.title.trim(), dueDate ?? undefined);
    return task.dueDate
      ? `已添加待办「${task.title}」，到期日为 ${task.dueDate}。`
      : `已添加待办「${task.title}」。`;
  };
}
