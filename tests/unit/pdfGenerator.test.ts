import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  createSubmissionPdfDocument,
  createTestSummaryPdfDocument,
  createCandidateAnalyticsPdfDocument,
} from '../../src/utils/pdfGenerator';
import {
  needsUnicodeRendering,
  containsRtlScript,
  wrapUnicodeTextLines,
  renderUnicodeTextToImage,
} from '../../src/utils/pdfUnicodeRenderer';
import type { TestPaper, TestAttempt, Candidate } from '../../src/types';

// Minimal valid 1x1 transparent PNG data URL for browser-canvas simulation in Node tests
const SAMPLE_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('Unit Tests: PDF Assessment Scorecard & Multilingual Report Generator', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('should generate a valid PDF document object without errors for ASCII submissions', () => {
    const sampleSubmission = {
      candidateName: 'Ramesh Sharma',
      candidateEmail: 'ramesh@rajsamand.gov.in',
      registrationId: 'RJ-2026-001',
      block: 'Rajsamand',
      testTitle: 'District General Assessment 2026',
      subject: 'General Studies & Reasoning',
      scoreObtained: 85,
      totalMarks: 100,
      scorePercentage: 85,
      correctCount: 17,
      wrongCount: 3,
      unattemptedCount: 0,
      timeTakenMinutes: 24,
      submittedAt: new Date().toISOString(),
      questions: [
        {
          id: 'q1',
          questionText: 'What is the headquarters of Rajsamand district?',
          options: ['Rajsamand', 'Udaipur', 'Kumbhalgarh', 'Nathdwara'],
          correctOptionIndex: 0,
          marks: 5,
        },
      ],
      answers: [
        {
          questionId: 'q1',
          selectedOptionIndex: 0,
          isCorrect: true,
          marksObtained: 5,
        },
      ],
    };

    const doc = createSubmissionPdfDocument(sampleSubmission);
    expect(doc).toBeDefined();

    const arrayBuffer = doc.output('arraybuffer');
    expect(arrayBuffer.byteLength).toBeGreaterThan(1000);
  });

  it('should accurately detect non-WinAnsi Unicode scripts across world languages and symbols', () => {
    // Pure English / WinAnsi punctuation should remain fast native vector text
    expect(needsUnicodeRendering('Census 2027 Assessment — Official Report • Page 1')).toBe(false);
    expect(needsUnicodeRendering('Option (A): 10–24 January 2027')).toBe(false);

    // Hindi / Devanagari & Rupee symbol
    expect(needsUnicodeRendering('भारत की जनगणना 2027, 1872 से कौन-सी जनगणना है?')).toBe(true);
    expect(needsUnicodeRendering('PE मानदेय ₹16,000; प्रशिक्षण भत्ता ₹600/दिन')).toBe(true);
    expect(needsUnicodeRendering('Fee: ₹500')).toBe(true);

    // Other Indian & global scripts
    expect(needsUnicodeRendering('தமிழ் வினா')).toBe(true);
    expect(needsUnicodeRendering('বাংলা প্রশ্ন')).toBe(true);
    expect(needsUnicodeRendering('ગુજરાતી પ્રશ્ન')).toBe(true);
    expect(needsUnicodeRendering('ਪੰਜਾਬੀ ਸਵਾਲ')).toBe(true);
    expect(needsUnicodeRendering('తెలుగు ప్రశ్న')).toBe(true);
    expect(needsUnicodeRendering('اردو سوال')).toBe(true);
    expect(needsUnicodeRendering('الاختبار الرسمي')).toBe(true);
    expect(needsUnicodeRendering('日本語のテスト問題')).toBe(true);
    expect(needsUnicodeRendering('中文考试题目')).toBe(true);
    expect(needsUnicodeRendering('한국어 시험')).toBe(true);
    expect(needsUnicodeRendering('Русский тест')).toBe(true);

    // RTL detection
    expect(containsRtlScript('اردو سوال')).toBe(true);
    expect(containsRtlScript('الاختبار الرسمي')).toBe(true);
    expect(containsRtlScript('भारत की जनगणना 2027')).toBe(false);
  });

  it('should wrap multilingual and non-spaced scripts cleanly without exceeding maxWidth', () => {
    // Simple deterministic mock width: 10px per character
    const measure = (s: string) => Array.from(s).length * 10;

    const hindiSentence = 'भारत की जनगणना 2027 के द्वितीय चरण (जनसंख्या गणना - PE) की संदर्भ तिथि क्या है?';
    const hindiLines = wrapUnicodeTextLines(hindiSentence, 200, measure);
    expect(hindiLines.length).toBeGreaterThan(2);
    for (const line of hindiLines) {
      expect(measure(line)).toBeLessThanOrEqual(200);
    }

    // Non-spaced CJK text must wrap cleanly along character/grapheme boundaries
    const cjkSentence = 'これはスペースのない非常に長い日本語のテスト質問文です確認してください';
    const cjkLines = wrapUnicodeTextLines(cjkSentence, 100, measure);
    expect(cjkLines.length).toBeGreaterThan(2);
    for (const line of cjkLines) {
      expect(measure(line)).toBeLessThanOrEqual(100);
    }
  });

  it('should render multilingual Test Summary Report (Hindi, ₹, Tamil, Arabic, CJK) via Canvas in browser mode without errors', () => {
    const fillTextCalls: string[] = [];
    const mockCtx = {
      font: '',
      fillStyle: '',
      textBaseline: 'top',
      textAlign: 'left',
      direction: 'ltr',
      measureText: (str: string) => ({ width: Array.from(str).length * 16 }),
      clearRect: vi.fn(),
      fillText: vi.fn((text: string) => {
        fillTextCalls.push(text);
      }),
    };
    const mockCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => mockCtx),
      toDataURL: vi.fn(() => SAMPLE_PNG_DATA_URL),
    };

    vi.stubGlobal('document', {
      createElement: vi.fn(() => mockCanvas),
    });

    // Verify direct rasterizer returns valid dimensions
    const rendered = renderUnicodeTextToImage('Option (B): PE मानदेय ₹16,000', 55, {
      fontSizePt: 8,
      color: '#1e293b',
    });
    expect(rendered).not.toBeNull();
    expect(rendered!.dataUrl).toBe(SAMPLE_PNG_DATA_URL);
    expect(rendered!.widthMm).toBeLessThanOrEqual(55);
    expect(rendered!.heightMm).toBeGreaterThan(0);

    const testPaper: TestPaper = {
      id: 'test-census-2027',
      title: 'Census 2027 Population Enumeration Phase Assessment',
      subject: 'जनगणना 2027 / Census Enumeration',
      timeLimitMinutes: 30,
      totalMarks: 3,
      passingMarks: 2,
      instructions: 'Answer all questions carefully.',
      accessCode: '123456',
      createdBy: 'Admin',
      createdAt: new Date().toISOString(),
      status: 'PUBLISHED',
      questions: [
        {
          id: 'q1',
          questionText: 'भारत की जनगणना 2027, 1872 से कौन-सी जनगणना है तथा यह संविधान की किस सूची का विषय है?',
          options: [
            '15वीं जनगणना; राज्य सूची',
            '16वीं जनगणना; क्रम संख्या 69',
            '17वीं जनगणना; समवर्ती सूची',
            '14वीं जनगणना; संघ सूची',
          ],
          correctOptionIndex: 1,
          marks: 1,
        },
        {
          id: 'q2',
          questionText: 'जनगणना 2027 में प्रगणक एवं पर्यवेक्षक को जनसंख्या गणना (PE) चरण के लिए देय मानदेय कितना है?',
          options: [
            'PE मानदेय ₹12,000',
            'PE मानदेय ₹16,000; प्रशिक्षण भत्ता ₹600/दिन (₹200/दिन जलपान सहित)',
            'PE मानदेय ₹10,000',
            'PE मानदेय ₹20,000',
          ],
          correctOptionIndex: 1,
          marks: 1,
        },
        {
          id: 'q3',
          questionText: 'Multilingual Check: தமிழ் • বাংলা • اردو • 日本語 • English (100%)',
          options: ['Option A', 'सही उत्तर / சரியான பதில் / 正解', 'Option C', 'Option D'],
          correctOptionIndex: 1,
          marks: 1,
        },
      ],
    };

    const candidates: Candidate[] = [
      {
        id: 'cand-1',
        name: 'नमन शर्मा (Naman)',
        email: 'naman@rajsamand.gov.in',
        phone: '9876543210',
        registrationId: 'RJ-2026-357',
        block: 'Rajsamand',
        activeStatus: true,
        password: 'hashed-password',
        createdAt: new Date().toISOString(),
      },
    ];

    const attempts: TestAttempt[] = [
      {
        id: 'att-1',
        testId: testPaper.id,
        testTitle: testPaper.title,
        candidateId: 'cand-1',
        candidateName: 'नमन शर्मा (Naman)',
        candidateEmail: 'naman@rajsamand.gov.in',
        scoreObtained: 3,
        totalMarks: 3,
        scorePercentage: 100,
        correctCount: 3,
        wrongCount: 0,
        unattemptedCount: 0,
        timeTakenMinutes: 2,
        status: 'PASSED',
        submittedAt: new Date().toISOString(),
        answers: testPaper.questions.map((q) => ({
          questionId: q.id,
          selectedOptionIndex: q.correctOptionIndex,
          isCorrect: true,
          marksObtained: 1,
        })),
      },
    ];

    const summaryDoc = createTestSummaryPdfDocument({ test: testPaper, attempts, candidates });
    expect(summaryDoc.output('arraybuffer').byteLength).toBeGreaterThan(2000);
    // Confirm Devanagari & multilingual strings were rasterized via Canvas 2D rather than WinAnsi Helvetica
    expect(fillTextCalls.some((line) => line.includes('भारत'))).toBe(true);
    expect(fillTextCalls.some((line) => line.includes('₹16,000'))).toBe(true);
    expect(fillTextCalls.some((line) => line.includes('தமிழ்'))).toBe(true);

    // Also verify Submission PDF & Candidate Analytics PDF with multilingual content
    const submissionDoc = createSubmissionPdfDocument({
      candidateName: 'नमन शर्मा',
      candidateEmail: 'naman@rajsamand.gov.in',
      registrationId: 'RJ-2026-357',
      testTitle: 'जनगणना 2027 मूल्यांकन',
      subject: 'भारत की जनगणना',
      scoreObtained: 3,
      totalMarks: 3,
      scorePercentage: 100,
      correctCount: 3,
      wrongCount: 0,
      unattemptedCount: 0,
      timeTakenMinutes: 2,
      questions: testPaper.questions,
      answers: attempts[0].answers,
    });
    expect(submissionDoc.output('arraybuffer').byteLength).toBeGreaterThan(2000);

    const analyticsDoc = createCandidateAnalyticsPdfDocument({
      tests: [testPaper],
      attempts,
      candidates,
    });
    expect(analyticsDoc.output('arraybuffer').byteLength).toBeGreaterThan(2000);
  });
});
