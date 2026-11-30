// A Vitest reporter for clients/t3/check.sh's watchdog: appends one line per event to the file named by
// CUPOLA_T3_PROGRESS, so the check can tell a suite that stopped making progress and name what was running.
//
//   start <file>              a test file began running
//   test <file> > <full name> a test is about to run (before its beforeEach hooks)
//   done <file>               every test in the file finished
//
// Paths are relative to the Vitest root. The reporter changes nothing about how tests run or are judged.
import * as FS from "node:fs";
import * as Path from "node:path";

export default class ProgressReporter {
  onInit(vitest) {
    this.root = vitest.config.root;
    this.file = process.env.CUPOLA_T3_PROGRESS;
  }

  write(line) {
    if (this.file) FS.appendFileSync(this.file, `${line}\n`);
  }

  name(testModule) {
    return Path.relative(this.root, testModule.moduleId);
  }

  onTestModuleStart(testModule) {
    this.write(`start ${this.name(testModule)}`);
  }

  onTestCaseReady(testCase) {
    this.write(`test ${this.name(testCase.module)} > ${testCase.fullName}`);
  }

  onTestModuleEnd(testModule) {
    this.write(`done ${this.name(testModule)}`);
  }
}
