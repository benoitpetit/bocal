import { serveBocalStdio } from "../../dist/index.js";

await serveBocalStdio({
  backend: {
    callTool: async () => {
      throw new Error("No tools in the shutdown-failure fixture.");
    },
  },
  shutdown: async () => {
    throw new Error("boom");
  },
});
