import type { HealthGuide, HealthKnowledgeResult } from "./types.ts";

/** Reviewed public guidance, with fixed sources. No patient data is sent to a search service. */
const guides: HealthGuide[] = [
  {
    id: "blood-pressure-recording",
    title: "怎样准备家庭血压记录",
    summary: [
      "血压读数由收缩压和舒张压两个数值组成，记录时同时保留单位。",
      "按照血压计说明和医护人员指导测量，注明测量时间和当时的情况。",
      "就诊时带上实际记录，与医护人员讨论；不要凭一条记录自行改变用药。",
    ],
    scope: "家庭记录与就医准备；不用于判断个人是否患病。",
    source: {
      publisher: "NHS",
      title: "Blood pressure test",
      url: "https://www.nhs.uk/tests-and-treatments/blood-pressure-test/",
      reviewedAt: "2025-11-25",
      checkedAt: "2026-10-24",
    },
  },
  {
    id: "blood-glucose-recording",
    title: "怎样记录血糖测量情况",
    summary: [
      "饮食、活动和药物等因素会影响血糖读数，记录实际数值、单位和测量情境。",
      "测量时间和频率应与医护人员商定，不把空腹和餐后读数直接混在一起比较。",
      "保留记录供复诊讨论；本应用不据此制定治疗方案或调整药物剂量。",
    ],
    scope: "血糖记录与医患沟通；不提供个人目标值或诊断。",
    source: {
      publisher: "CDC",
      title: "Monitoring Your Blood Sugar",
      url: "https://www.cdc.gov/diabetes/diabetes-testing/monitoring-blood-sugar.html",
      reviewedAt: "2024-05-15",
      checkedAt: "2026-10-24",
    },
  },
  {
    id: "appointment-preparation",
    title: "复诊前可以准备什么",
    summary: [
      "提前列出最想咨询的问题，并把最关心的问题放在前面。",
      "带上目前实际使用的药物清单和健康记录，供医生核对。",
      "需要时可请信任的家人陪同，带上平时使用的眼镜或助听器。",
    ],
    scope: "一般就医准备；提醒时间按用户与医生已确定的安排保存。",
    source: {
      publisher: "National Institute on Aging",
      title: "How To Prepare for a Doctor’s Appointment",
      url: "https://www.nia.nih.gov/health/medical-care-and-appointments/how-prepare-doctors-appointment",
      reviewedAt: "2020-02-03",
      checkedAt: "2026-10-24",
    },
  },
];
export function searchHealthKnowledge(query: string): HealthKnowledgeResult {
  const ids = new Set<string>();
  if (/血压|blood pressure/iu.test(query)) ids.add("blood-pressure-recording");
  if (/血糖|glucose|blood sugar/iu.test(query)) ids.add("blood-glucose-recording");
  if (/就医|复诊|看医生|看病|用药清单|appointment/iu.test(query))
    ids.add("appointment-preparation");
  const selected = guides.filter((g) => ids.has(g.id));
  return structuredClone({
    kind: "health_knowledge",
    title: "健康记录与就医准备资料",
    guides: selected,
    missing: selected.length ? [] : ["目前没有已核实的匹配资料，请咨询医护人员或缩小问题范围。"],
  });
}
