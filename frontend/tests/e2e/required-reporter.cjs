// Required workflows must execute and pass every selected test.
class RequiredReporter {
  constructor() {
    this.total = 0;
    this.completed = 0;
    this.incomplete = [];
  }

  onBegin(_config, suite) {
    this.total = suite.allTests().length;
  }

  onTestEnd(test, result) {
    this.completed += 1;
    if (test.expectedStatus !== 'passed' || result.status !== 'passed') {
      this.incomplete.push(`${test.titlePath().join(' > ')} (${result.status}, expected ${test.expectedStatus})`);
    }
  }

  onEnd() {
    if (this.total === 0 || this.completed !== this.total || this.incomplete.length) {
      console.error('Required Playwright tests did not all pass.', this.incomplete.join('\n'));
      return { status: 'failed' };
    }
  }
}

module.exports = RequiredReporter;
