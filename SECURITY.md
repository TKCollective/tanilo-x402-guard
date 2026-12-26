# Security policy

`@tanilo/x402-guard` runs before an x402 payment is created, so a defect in it can affect whether money is spent.
Please report anything that looks like one privately.

## Reporting a vulnerability

Do not open a public issue or pull request for a suspected vulnerability.

Report it through GitHub's private vulnerability reporting for this repository: open the repository's
**Security** tab and choose **Report a vulnerability**. The report is not public. It goes to the
maintainer, who may share it in confidence with reviewers and tools used to assess and fix it.

Please include:

- the package version, your Node.js version, and the versions of `@x402/core` and `@x402/fetch`;
- your guard options, with addresses, URLs and prices replaced by placeholders if you prefer;
- what you expected the guard to do and what it did, ideally with the `decision` object passed to `onDecision`;
- whether the behavior is in local mode, signed mode or both.

Use mocks and local sellers when you reproduce a problem. Please do not test against other people's services,
and do not make real payments to demonstrate an issue.

## What to expect

This package is maintained by one person. Every report is read and answered as soon as practical. There is no
guaranteed response time. If a report is confirmed, we will coordinate a disclosure date with you, share a fix
before it is published when useful, and credit you in the changelog and advisory unless you ask us not to.

## Supported versions

| Version | Supported |
| --- | --- |
| 0.3.x | yes |
| 0.2.x and earlier | no: upgrade to 0.3.x. These versions find your terms by the URL the seller's 402 names; see the 0.3.0 entry in [CHANGELOG.md](CHANGELOG.md). |

## Scope

In scope: a payment the guard allows that its documentation says it stops; a way to change a decision, or the
payment that is sent, after the guard has decided; a signed result that is used without the checks the README
describes.

Out of scope, because the README states them as limits: the authenticity of the terms and cap you supply; who
controls an address; spending across simultaneous requests when the caller does not reserve funds; clients that
do not send requests through the guarded fetch.
