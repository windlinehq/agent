const maxBytes = 65_536;

export interface ProjectIcon {
  mimeType: "image/svg+xml" | "image/png" | "image/webp";
  data: string;
  monochrome?: boolean;
}

// Scope inputs can come from untyped plugins. Copy only the image fields.
export function projectIcon(value: unknown): ProjectIcon {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid project icon.");
  const { mimeType, data, monochrome } = value as Record<string, unknown>;
  if ((mimeType !== "image/svg+xml" && mimeType !== "image/png" && mimeType !== "image/webp") ||
      (monochrome !== undefined && typeof monochrome !== "boolean") ||
      typeof data !== "string" || !data || data.length > 4 * Math.ceil(maxBytes / 3)) {
    throw new TypeError("Expected a base64 SVG, PNG or WebP project icon up to 64 KiB.");
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > maxBytes || bytes.toString("base64") !== data) throw new TypeError("Invalid project icon data.");
  return { mimeType, data, ...(monochrome === undefined ? {} : { monochrome }) };
}
