import type { BotSkill } from "@t3tools/contracts";

function escapeXmlAttribute(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/&/gu, "&amp;")
    .replace(/"/gu, "&quot;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;");
}

function neutralizeClosingTag(value: string): string {
  return value
    .replace(/<\/t3_bot_instructions/giu, "\u2039/t3_bot_instructions")
    .replace(/<\/t3_bot_skills/giu, "\u2039/t3_bot_skills");
}

function sanitizeInlineField(value: string): string {
  return neutralizeClosingTag(value.replace(/[\r\n\u0000-\u001f\u007f]+/gu, " ").trim());
}

export function formatBotThreadInstructions(input: {
  readonly botName: string;
  readonly instructions: string;
  readonly skills?: ReadonlyArray<BotSkill> | undefined;
}): string {
  const safeName = escapeXmlAttribute(input.botName);
  const safeBody = neutralizeClosingTag(input.instructions.trim());
  const instructionsBlock = [
    `<t3_bot_instructions bot_name="${safeName}">`,
    "The user's saved instructions for this thread. T3 Code instructions above still apply.",
    "",
    safeBody,
    "</t3_bot_instructions>",
  ].join("\n");

  const skills = input.skills;
  if (skills === undefined || skills.length === 0) {
    return instructionsBlock;
  }

  const skillLines = skills.map((skill) => {
    const safeSkillName = sanitizeInlineField(skill.name);
    const safeSkillPath = sanitizeInlineField(skill.path);
    const safeSkillDescription =
      skill.description !== undefined ? sanitizeInlineField(skill.description) : "";
    return safeSkillDescription.length > 0
      ? `- ${safeSkillName} (${safeSkillPath}): ${safeSkillDescription}`
      : `- ${safeSkillName} (${safeSkillPath})`;
  });

  const skillsBlock = [
    "<t3_bot_skills>",
    "Specialized skills attached to this bot. When user input or the bot instructions above match a skill, read its SKILL.md file in full before executing. Do not read unrelated skills up front.",
    "",
    ...skillLines,
    "</t3_bot_skills>",
  ].join("\n");

  return `${instructionsBlock}\n\n${skillsBlock}`;
}
