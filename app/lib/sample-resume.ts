// The fictional sample résumé behind the "Try with a sample résumé" chip on the start page.
// A copy of lib/tools/fixtures/resume-fictional-developer.txt: the browser bundle cannot import a .txt file without a
// bundler rule, so the text is duplicated here; __tests__/sample-resume.test.ts fails if the two drift apart.
export const SAMPLE_RESUME = `Sam Sample (fictional) - Junior Software Developer, Berlin

Experience
2023-2025  Junior Software Developer, Example Apps GmbH
- Built REST APIs in TypeScript and Node.js and wrote unit tests with Jest
- Set up CI pipelines in GitHub Actions and deployed containers to AWS
- Trained a machine-learning model in Python (scikit-learn) to classify support tickets
- Fixed security findings from penetration tests (OWASP Top 10, input validation)
- Redesigned the onboarding screens in Figma with the product designer; conversion +12%
- Pair programming and code reviews in a team of five

Education
2023  B.Sc. Computer Science, Example University

Other
Open-source contributions; completed online courses in cloud architecture (2024)
Languages: English (C1), German (B1)
`;
