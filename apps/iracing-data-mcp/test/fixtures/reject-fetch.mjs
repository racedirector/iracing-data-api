globalThis.fetch = async () => {
  process.stderr.write("Unexpected upstream fetch\n");
  throw new Error("Unexpected upstream fetch");
};
process.stderr.write("Offline fetch fixture active\n");
