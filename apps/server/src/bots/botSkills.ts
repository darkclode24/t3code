import * as NodeOS from "node:os";

import {
  BOT_SKILLS_MAX_COUNT,
  BotOperationError,
  type BotSkill,
  type DiscoverableBotSkill,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { parse as parseYamlDocument } from "yaml";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";

const MAX_FRONTMATTER_BYTES = 16 * 1024;
const FRONTMATTER_READ_CHUNK_BYTES = 1024;
const SKILL_NAME_MAX_LENGTH = 128;
const SKILL_DESCRIPTION_MAX_LENGTH = 500;
const SKILL_PATH_MAX_LENGTH = 1024;

const SkillFrontmatter = Schema.Struct({
  name: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeSkillFrontmatter = Schema.decodeUnknownSync(SkillFrontmatter);

export interface RawBotSkillInput {
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly path: string;
}

export interface DiscoverBotSkillsOptions {
  readonly userHome?: string | undefined;
  readonly stateDir?: string | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength).trimEnd();
}

function normalizeTextField(value: string | undefined, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return truncate(trimmed, maxLength);
}

function fallbackSkillNameFromPath(pathApi: Path.Path, filePath: string): string {
  const base = pathApi.basename(filePath);
  if (base.toLowerCase() === "skill.md") {
    const parent = pathApi.basename(pathApi.dirname(filePath));
    if (parent.length > 0 && parent !== "." && parent !== pathApi.sep) {
      return truncate(parent, SKILL_NAME_MAX_LENGTH);
    }
  }
  const stem = base.replace(/\.md$/iu, "").trim();
  return truncate(stem || base || "skill", SKILL_NAME_MAX_LENGTH);
}

function parseSkillFrontmatter(contents: string): {
  readonly name?: string | undefined;
  readonly description?: string | undefined;
} {
  const normalized = contents.startsWith("\uFEFF") ? contents.slice(1) : contents;
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(normalized);
  if (!match) return {};
  try {
    const parsed = decodeSkillFrontmatter(
      parseYamlDocument(match[1] ?? "", {
        schema: "failsafe",
        customTags: ["null"],
      }) ?? {},
    );
    const name = normalizeTextField(parsed.name ?? undefined, SKILL_NAME_MAX_LENGTH);
    const description = normalizeTextField(
      parsed.description ?? undefined,
      SKILL_DESCRIPTION_MAX_LENGTH,
    );
    return {
      ...(name !== undefined ? { name } : {}),
      ...(description !== undefined ? { description } : {}),
    };
  } catch {
    return {};
  }
}

const readBoundedFrontmatter = Effect.fn("botSkills.readBoundedFrontmatter")(function* (
  fs: FileSystem.FileSystem,
  filePath: string,
) {
  const info = yield* fs.stat(filePath).pipe(Effect.option);
  if (info._tag === "None" || info.value.type !== "File") {
    return {} as {
      readonly name?: string | undefined;
      readonly description?: string | undefined;
    };
  }
  const chunksOpt = yield* fs
    .stream(filePath, {
      bytesToRead: MAX_FRONTMATTER_BYTES,
      chunkSize: FRONTMATTER_READ_CHUNK_BYTES,
    })
    .pipe(Stream.runCollect, Effect.option);
  if (chunksOpt._tag === "None") {
    return {} as {
      readonly name?: string | undefined;
      readonly description?: string | undefined;
    };
  }
  const text = Buffer.concat(chunksOpt.value).toString("utf8");
  return parseSkillFrontmatter(text);
});

const resolveSkillFilePath = Effect.fn("botSkills.resolveSkillFilePath")(function* (
  fs: FileSystem.FileSystem,
  pathApi: Path.Path,
  rawPath: string,
) {
  const info = yield* fs.stat(rawPath).pipe(Effect.option);
  if (info._tag === "Some" && info.value.type === "Directory") {
    const candidate = pathApi.join(rawPath, "SKILL.md");
    const candidateInfo = yield* fs.stat(candidate).pipe(Effect.option);
    if (candidateInfo._tag === "Some" && candidateInfo.value.type === "File") {
      return candidate;
    }
  }
  return rawPath;
});

const canonicalPathKey = (
  fs: FileSystem.FileSystem,
  pathApi: Path.Path,
  skillPath: string,
): Effect.Effect<string> =>
  fs.realPath(skillPath).pipe(
    Effect.orElseSucceed(() => pathApi.resolve(skillPath)),
    Effect.map((resolved) => (pathApi.sep === "\\" ? resolved.toLowerCase() : resolved)),
  );

const scanSkillDirectory = Effect.fn("botSkills.scanSkillDirectory")(function* (
  fs: FileSystem.FileSystem,
  pathApi: Path.Path,
  rootDir: string,
  source: "bot" | "agents",
) {
  const entriesOpt = yield* fs.readDirectory(rootDir).pipe(Effect.option);
  if (entriesOpt._tag === "None") {
    return [] as Array<DiscoverableBotSkill>;
  }
  const discovered: Array<DiscoverableBotSkill> = [];
  for (const entry of entriesOpt.value) {
    const skillFilePath = pathApi.join(rootDir, entry, "SKILL.md");
    const infoOpt = yield* fs.stat(skillFilePath).pipe(Effect.option);
    if (infoOpt._tag === "None" || infoOpt.value.type !== "File") {
      continue;
    }
    if (skillFilePath.length > SKILL_PATH_MAX_LENGTH) {
      continue;
    }
    const frontmatter = yield* readBoundedFrontmatter(fs, skillFilePath);
    const name = frontmatter.name ?? truncate(entry.trim() || "skill", SKILL_NAME_MAX_LENGTH);
    discovered.push({
      name,
      ...(frontmatter.description !== undefined ? { description: frontmatter.description } : {}),
      path: skillFilePath,
      source,
    });
  }
  return discovered;
});

export const discoverAvailableBotSkills = Effect.fn("botSkills.discoverAvailableBotSkills")(
  function* (options?: DiscoverBotSkillsOptions) {
    const fs = yield* FileSystem.FileSystem;
    const pathApi = yield* Path.Path;
    const stateDir = options?.stateDir ?? (yield* ServerConfig.ServerConfig).stateDir;
    const userHome = options?.userHome ?? NodeOS.homedir();
    const providers =
      options?.providers ?? (yield* (yield* ProviderRegistry.ProviderRegistry).getProviders);

    const botSkillsDir = pathApi.join(stateDir, "bots", "skills");
    const agentsSkillsDir = pathApi.join(userHome, ".agents", "skills");

    const botSkills = yield* scanSkillDirectory(fs, pathApi, botSkillsDir, "bot");
    const agentsSkills = yield* scanSkillDirectory(fs, pathApi, agentsSkillsDir, "agents");

    const providerSkills: Array<DiscoverableBotSkill> = [];
    for (const provider of providers) {
      if (!provider.enabled) continue;
      for (const skill of provider.skills) {
        if (!skill.enabled) continue;
        const trimmedPath = skill.path.trim();
        if (trimmedPath.length === 0) continue;
        const resolvedPath = yield* resolveSkillFilePath(fs, pathApi, trimmedPath);
        if (resolvedPath.length > SKILL_PATH_MAX_LENGTH) continue;
        const name =
          normalizeTextField(skill.name, SKILL_NAME_MAX_LENGTH) ??
          fallbackSkillNameFromPath(pathApi, resolvedPath);
        const description = normalizeTextField(
          skill.description ?? skill.shortDescription,
          SKILL_DESCRIPTION_MAX_LENGTH,
        );
        const displayName = normalizeTextField(skill.displayName, SKILL_NAME_MAX_LENGTH);
        providerSkills.push({
          name,
          ...(description !== undefined ? { description } : {}),
          path: resolvedPath,
          source: "provider",
          ...(displayName !== undefined ? { displayName } : {}),
        });
      }
    }

    const deduped = new Map<string, DiscoverableBotSkill>();
    for (const candidate of [...botSkills, ...agentsSkills, ...providerSkills]) {
      const key = yield* canonicalPathKey(fs, pathApi, candidate.path);
      if (!deduped.has(key)) {
        deduped.set(key, candidate);
      }
    }

    const sorted = Array.from(deduped.values()).toSorted((left, right) => {
      const byName = left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
      if (byName !== 0) return byName;
      return left.path.localeCompare(right.path);
    });
    return sorted;
  },
);

export const normalizeBotSkills = Effect.fn("botSkills.normalizeBotSkills")(function* (
  rawSkills: ReadonlyArray<RawBotSkillInput>,
): Effect.fn.Return<Array<BotSkill>, BotOperationError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;

  const seen = new Set<string>();
  const normalized: Array<BotSkill> = [];

  for (const rawSkill of rawSkills) {
    const trimmedPath = rawSkill.path.trim();
    if (trimmedPath.length === 0) {
      return yield* new BotOperationError({
        code: "invalid_input",
        message: "Bot skill path cannot be empty.",
      });
    }
    const resolvedPath = yield* resolveSkillFilePath(fs, pathApi, trimmedPath);
    if (resolvedPath.length > SKILL_PATH_MAX_LENGTH) {
      return yield* new BotOperationError({
        code: "invalid_input",
        message: `Bot skill path exceeds ${SKILL_PATH_MAX_LENGTH} characters.`,
      });
    }

    const key = yield* canonicalPathKey(fs, pathApi, resolvedPath);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    let name = normalizeTextField(rawSkill.name, SKILL_NAME_MAX_LENGTH);
    let description = normalizeTextField(rawSkill.description, SKILL_DESCRIPTION_MAX_LENGTH);

    if (name === undefined || description === undefined) {
      const frontmatter = yield* readBoundedFrontmatter(fs, resolvedPath);
      name ??= frontmatter.name;
      description ??= frontmatter.description;
    }

    const finalName = name ?? fallbackSkillNameFromPath(pathApi, resolvedPath);
    normalized.push({
      name: finalName,
      ...(description !== undefined ? { description } : {}),
      path: resolvedPath,
    });
  }

  if (normalized.length > BOT_SKILLS_MAX_COUNT) {
    return yield* new BotOperationError({
      code: "limit_exceeded",
      message: `A bot can attach at most ${BOT_SKILLS_MAX_COUNT} skills.`,
    });
  }

  return normalized;
});
