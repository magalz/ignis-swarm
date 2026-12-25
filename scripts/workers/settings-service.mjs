export function createSettingsService() {
  return {
    async handle() {
      return { content: [{ type: "text", text: "" }], structuredContent: {}, isError: false };
    },
  };
}
