function escapeXmlAttribute(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/&/gu, "&amp;")
    .replace(/"/gu, "&quot;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;");
}

function neutralizeClosingTag(value: string): string {
  return value.replace(/<\/t3_bot_instructions/giu, "\u2039/t3_bot_instructions");
}

export function formatBotThreadInstructions(input: {
  readonly botName: string;
  readonly instructions: string;
}): string {
  const safeName = escapeXmlAttribute(input.botName);
  const safeBody = neutralizeClosingTag(input.instructions.trim());
  return [
    `<t3_bot_instructions bot_name="${safeName}">`,
    "The user's saved instructions for this thread. T3 Code instructions above still apply.",
    "",
    safeBody,
    "</t3_bot_instructions>",
  ].join("\n");
}
