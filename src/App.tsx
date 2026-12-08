import React, { useState, useEffect } from 'react';
import { Candidate, TestPaper, TestAttempt, EmailLog, UserRole, TypingTest, TypingAttempt } from './types';
import {
  INITIAL_CANDIDATES,
  INITIAL_TESTS,
  INITIAL_ATTEMPTS,
  INITIAL_EMAIL_LOGS,
} from './data/mockData';
import { INITIAL_TYPING_TESTS, INITIAL_TYPING_ATTEMPTS } from './data/defaultTypingData';
import { Navbar } from './components/Navbar';
import { AdminDashboard } from './components/AdminDashboard';
import { TestUploadSection } from './components/TestUploadSection';
import { CandidateManagement } from './components/CandidateManagement';
import { CandidatePortal } from './components/CandidatePortal';
import { AssessmentRunner } from './components/AssessmentRunner';
import { TestResultView } from './components/TestResultView';
import { ProgressReportModal } from './components/ProgressReportModal';
import { LoginModal } from './components/LoginModal';
import { PortalLoginPage } from './components/PortalLoginPage';
import { EmailLogView } from './components/EmailLogView';
import { PublishedTestPapersView } from './components/PublishedTestPapersView';
import { TypingTestSection } from './components/typing/TypingTestSection';
import { ThemePreviewModal, APP_THEMES } from './components/ThemePreviewModal';
import { DesktopSetupModal } from './components/DesktopSetupModal';
import { AndroidAppModal } from './components/AndroidAppModal';
import { applyThemeToDOM } from './utils/themeManager';
import { safeStorage } from './utils/safeStorage';
import { isCandidateRegisteredForTyping, isCandidateTypingOnly } from './utils/candidateUtils';
import { Monitor } from 'lucide-react';
import { sendEmailAPI } from './services/api';
import { createSubmissionPdfDocument } from './utils/pdfGenerator';
import { OFFICIAL_PORTAL_URL } from './utils/qrCodeGenerator';
import {
  subscribeCandidates,
  subscribeTests,
  subscribeAttempts,
  subscribeEmailLogs,
  subscribeTypingTests,
  subscribeTypingAttempts,
  subscribeAdminPassword,
  saveCandidateToFirestore,
  deleteCandidateFromFirestore,
  toggleCandidateStatusInFirestore,
  saveTestToFirestore,
  deleteTestFromFirestore,
  saveAttemptToFirestore,
  saveEmailLogToFirestore,
  saveTypingTestToFirestore,
  deleteTypingTestFromFirestore,
  saveTypingAttemptToFirestore,
  deleteTypingAttemptFromFirestore,
  seedInitialDataIfEmpty,
  recalculateAndSyncExistingAttemptsAccuracy,
} from './services/firestoreService';

export default function App() {
  // Dark Mode State
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    const saved = safeStorage.getItem('rajsamand_dark_mode');
    return saved !== null ? saved === 'true' : false;
  });

  // Active Visual Theme State (1-12 Minimalist Themes)
  const [themeId, setThemeId] = useState<string>(() => {
    return safeStorage.getItem('rajsamand_theme_id', 'nordic-arctic') || 'nordic-arctic';
  });
  const [isThemeModalOpen, setIsThemeModalOpen] = useState<boolean>(false);
  const [isDesktopModalOpen, setIsDesktopModalOpen] = useState<boolean>(false);
  const [isAndroidModalOpen, setIsAndroidModalOpen] = useState<boolean>(false);
  const [deferredPrompt, setDeferredPrompt] = useState<any>(null);

  useEffect(() => {
    const promptHandler = (e: any) => {
      e.preventDefault();
      setDeferredPrompt(e);
    };
    window.addEventListener('beforeinstallprompt', promptHandler);
    return () => window.removeEventListener('beforeinstallprompt', promptHandler);
  }, []);

  // Open Windows Desktop Confirmation Modal
  const handleTriggerDesktopInstall = () => {
    setIsDesktopModalOpen(true);
  };

  const handleTriggerAndroidInstall = () => {
    setIsAndroidModalOpen(true);
  };

  useEffect(() => {
    safeStorage.setItem('rajsamand_theme_id', themeId);
    safeStorage.setItem('rajsamand_dark_mode', String(darkMode));
    if (darkMode) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
    // Apply dynamic colors, backgrounds, borders & accents safely
    try {
      applyThemeToDOM(themeId, darkMode);
    } catch (err) {
      console.warn('Failed to apply theme to DOM:', err);
    }
  }, [themeId, darkMode]);

  // Auth State - Opens on the official Sign In Home screen by default
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [role, setRole] = useState<UserRole>('CANDIDATE');
  const [activeCandidate, setActiveCandidate] = useState<Candidate | undefined>(undefined);
  const [showLoginModal, setShowLoginModal] = useState<boolean>(false);

  // Active Navigation Tab & Editing State
  const [activeTab, setActiveTab] = useState<string>('analytics');
  const [editingTest, setEditingTest] = useState<TestPaper | null>(null);

  // Firestore Real-Time Application Data State
  const [candidates, setCandidates] = useState<Candidate[]>(INITIAL_CANDIDATES);
  const [tests, setTests] = useState<TestPaper[]>(INITIAL_TESTS);
  const [attempts, setAttempts] = useState<TestAttempt[]>(INITIAL_ATTEMPTS);
  const [emailLogs, setEmailLogs] = useState<EmailLog[]>(INITIAL_EMAIL_LOGS);
  const [typingTests, setTypingTests] = useState<TypingTest[]>(INITIAL_TYPING_TESTS);
  const [typingAttempts, setTypingAttempts] = useState<TypingAttempt[]>(INITIAL_TYPING_ATTEMPTS);

  // Firestore Real-time subscriptions & seed init
  useEffect(() => {
    seedInitialDataIfEmpty(
      INITIAL_CANDIDATES,
      INITIAL_TESTS,
      INITIAL_ATTEMPTS,
      INITIAL_EMAIL_LOGS,
      INITIAL_TYPING_TESTS
    );

    const unsubCand = subscribeCandidates((data) => {
      if (data.length > 0) setCandidates(data);
    });

    const unsubTests = subscribeTests((data) => {
      setTests(data);
    });

    const unsubAttempts = subscribeAttempts((data) => {
      setAttempts(data);
    });

    const unsubLogs = subscribeEmailLogs((data) => {
      if (data.length > 0) setEmailLogs(data);
    });

    const unsubTypingTests = subscribeTypingTests((data) => {
      if (data.length > 0) setTypingTests(data);
    });

    const unsubTypingAttempts = subscribeTypingAttempts((data) => {
      setTypingAttempts(data);
    });

    // Automatically recalculate and sync accuracy for any existing attempts in database
    recalculateAndSyncExistingAttemptsAccuracy().catch(() => {});

    const unsubAdmin = subscribeAdminPassword(() => {
      // Sync admin password in real-time
    });

    return () => {
      unsubCand();
      unsubTests();
      unsubAttempts();
      unsubLogs();
      unsubTypingTests();
      unsubTypingAttempts();
      unsubAdmin();
    };
  }, []);

  const handleResetData = () => {
    if (window.confirm('Are you sure you want to reset local view state? Data is synchronized with Cloud Firestore.')) {
      setCandidates([]);
      setTests([]);
      setAttempts([]);
      setEmailLogs([]);
      setTypingTests([]);
      setTypingAttempts([]);
    }
  };

  // Typing Assessment Handlers
  const handleSaveTypingTest = async (testToSave: TypingTest) => {
    setTypingTests((prev) => {
      const exists = prev.some((t) => t.id === testToSave.id);
      if (exists) {
        return prev.map((t) => (t.id === testToSave.id ? testToSave : t));
      }
      return [testToSave, ...prev];
    });
    await saveTypingTestToFirestore(testToSave);
  };

  const handleDeleteTypingTest = async (testId: string) => {
    const target = typingTests.find((t) => t.id === testId);
    setTypingTests((prev) => prev.filter((t) => t.id !== testId));
    setTypingAttempts((prev) =>
      prev.filter((a) => a.typingTestId !== testId && (!target?.title || a.testTitle !== target.title))
    );
    await deleteTypingTestFromFirestore(testId, target?.title);
  };

  const handleSaveTypingAttempt = async (attemptToSave: TypingAttempt) => {
    setTypingAttempts((prev) => [attemptToSave, ...prev]);
    await saveTypingAttemptToFirestore(attemptToSave);
  };

  const handleDeleteTypingAttempt = async (attemptId: string) => {
    setTypingAttempts((prev) => prev.filter((a) => a.id !== attemptId));
    await deleteTypingAttemptFromFirestore(attemptId);
  };

  // Active Flow Screens
  const [activeTakingTest, setActiveTakingTest] = useState<TestPaper | null>(null);
  const [activeViewingResult, setActiveViewingResult] = useState<{
    attempt: TestAttempt;
    test: TestPaper;
  } | null>(null);
  const [selectedReportCandidate, setSelectedReportCandidate] = useState<Candidate | null>(null);

  // Handlers for Candidate Actions
  const handleAddCandidate = async (newCand: Candidate) => {
    setCandidates((prev) => {
      const exists = prev.some((c) => c.id === newCand.id);
      if (exists) {
        return prev.map((c) => (c.id === newCand.id ? newCand : c));
      }
      return [newCand, ...prev];
    });
    await saveCandidateToFirestore(newCand);
  };

  const handleUpdateCandidate = async (updatedCand: Candidate) => {
    setCandidates((prev) => prev.map((c) => (c.id === updatedCand.id ? updatedCand : c)));
    await saveCandidateToFirestore(updatedCand);
  };

  const handleDeleteCandidate = async (candidateId: string) => {
    const candToDelete = candidates.find((c) => c.id === candidateId);
    const candEmail = candToDelete?.email?.toLowerCase().trim();

    // 1. Remove candidate from local state
    setCandidates((prev) => prev.filter((c) => c.id !== candidateId));

    // 2. Cascade remove test submissions / attempts of deleted candidate
    setAttempts((prev) =>
      prev.filter((a) => {
        const matchId = a.candidateId === candidateId;
        const matchEmail =
          candEmail && a.candidateEmail && a.candidateEmail.toLowerCase().trim() === candEmail;
        return !matchId && !matchEmail;
      })
    );

    // 3. Cascade remove typing attempts of deleted candidate
    setTypingAttempts((prev) =>
      prev.filter((a) => {
        const matchId = a.candidateId === candidateId;
        const matchEmail =
          candEmail && a.candidateEmail && a.candidateEmail.toLowerCase().trim() === candEmail;
        return !matchId && !matchEmail;
      })
    );

    // 4. Delete candidate and associated test submissions from Firestore
    await deleteCandidateFromFirestore(candidateId, candEmail);
  };

  const handleToggleCandidateStatus = async (id: string) => {
    const candidate = candidates.find((c) => c.id === id);
    if (candidate) {
      setCandidates((prev) =>
        prev.map((c) => (c.id === id ? { ...c, activeStatus: !c.activeStatus } : c))
      );
      await toggleCandidateStatusInFirestore(id, candidate.activeStatus);
    }
  };

  const handlePublishTest = async (testToSave: TestPaper) => {
    setTests((prev) => {
      const exists = prev.some((t) => t.id === testToSave.id);
      if (exists) {
        return prev.map((t) => (t.id === testToSave.id ? testToSave : t));
      }
      return [testToSave, ...prev];
    });

    setEditingTest(null);
    await saveTestToFirestore(testToSave);

    // Determine target candidates to notify
    let candidatesToNotify: Candidate[] = [];
    if (
      testToSave.assignedCandidateIds &&
      testToSave.assignedCandidateIds.length > 0 &&
      !testToSave.assignedCandidateIds.includes('ALL')
    ) {
      // ONLY assigned candidates
      candidatesToNotify = candidates.filter(
        (cand) => cand.activeStatus && testToSave.assignedCandidateIds!.includes(cand.id)
      );
    } else {
      // All active candidates
      candidatesToNotify = candidates.filter((cand) => cand.activeStatus);
    }

    // Notify assigned candidates via Resend
    for (const cand of candidatesToNotify) {
      try {
        const res = await sendEmailAPI({
          type: 'TEST_ASSIGNED',
          candidateEmail: cand.email,
          candidateName: cand.name,
          details: {
            testTitle: testToSave.title,
            testId: testToSave.id,
            accessCode: testToSave.accessCode,
            subject: testToSave.subject,
            duration: testToSave.timeLimitMinutes,
            totalQuestions: testToSave.questions.length,
            portalUrl: OFFICIAL_PORTAL_URL,
            attemptUrl: `${OFFICIAL_PORTAL_URL}/?attempt=true&testId=${encodeURIComponent(testToSave.id)}&code=${encodeURIComponent(testToSave.accessCode)}&email=${encodeURIComponent(cand.email)}`,
          },
        });

        const log: EmailLog = {
          id: `log-${Date.now()}-${cand.id}`,
          toEmail: cand.email,
          toName: cand.name,
          type: 'TEST_ASSIGNED',
          subject: `📝 Assessment Assigned: ${testToSave.title}`,
          sentAt: new Date().toISOString(),
          status: (res.sentRealEmail || res.smtpMessageId || res.etherealPreviewUrl) ? 'SENT' : 'SIMULATED',
          previewUrl: res.etherealPreviewUrl || undefined,
        };
        setEmailLogs((prev) => [log, ...prev]);
        await saveEmailLogToFirestore(log);
      } catch (e) {
        console.warn('Email notice logged locally.');
      }
    }
  };

  const handleDeleteTest = async (testId: string) => {
    const target = tests.find((t) => t.id === testId);
    setTests((prev) => prev.filter((t) => t.id !== testId));
    // Immediately remove all attempts associated with this test from state so statistics and leaderboards update
    setAttempts((prev) =>
      prev.filter((a) => a.testId !== testId && (!target?.title || a.testTitle !== target.title))
    );
    if (editingTest?.id === testId) {
      setEditingTest(null);
    }
    if (activeTakingTest?.id === testId) {
      setActiveTakingTest(null);
    }
    if (activeViewingResult?.test.id === testId) {
      setActiveViewingResult(null);
    }
    await deleteTestFromFirestore(testId, target?.title);
  };

  // Submit Test Handler
  const handleSubmitTestAttempt = async (newAttempt: TestAttempt) => {
    const testPaper = tests.find((t) => t.id === newAttempt.testId);

    // 1. Generate client-side Assessment Report PDF base64 for instant, reliable attachment
    let pdfBase64: string | undefined = undefined;
    const cleanCandName = (newAttempt.candidateName || 'Candidate').replace(/[^a-zA-Z0-9]/g, '_');
    const cleanTestTitle = (newAttempt.testTitle || 'Assessment').replace(/[^a-zA-Z0-9]/g, '_');
    const pdfFilename = `Assessment_Report_${cleanCandName}_${cleanTestTitle}.pdf`;

    try {
      const pdfDoc = createSubmissionPdfDocument({
        candidateName: newAttempt.candidateName,
        candidateEmail: newAttempt.candidateEmail,
        registrationId: activeCandidate?.registrationId || 'RJ-CAND-2026',
        block: newAttempt.block,
        testTitle: newAttempt.testTitle,
        subject: testPaper?.subject,
        scoreObtained: newAttempt.scoreObtained,
        totalMarks: newAttempt.totalMarks,
        scorePercentage: newAttempt.scorePercentage,
        correctCount: newAttempt.correctCount,
        wrongCount: newAttempt.wrongCount,
        unattemptedCount: newAttempt.unattemptedCount,
        timeTakenMinutes: newAttempt.timeTakenMinutes,
        submittedAt: newAttempt.submittedAt,
        questions: testPaper?.questions,
        answers: newAttempt.answers,
      });

      const dataUri = pdfDoc.output('datauristring');
      if (dataUri && dataUri.includes(',')) {
        pdfBase64 = dataUri.split(',')[1];
      }
    } catch (pdfErr) {
      console.warn('Could not generate client-side PDF for submission email:', pdfErr);
    }

    const initialAttemptToSave: TestAttempt = {
      ...newAttempt,
      emailSent: false,
    };

    setAttempts((prev) => [initialAttemptToSave, ...prev]);
    setActiveTakingTest(null);
    await saveAttemptToFirestore(initialAttemptToSave);

    if (testPaper) {
      setActiveViewingResult({
        attempt: initialAttemptToSave,
        test: testPaper,
      });
    }

    // Auto-send submission assessment report PDF to candidate email
    try {
      const res = await sendEmailAPI({
        type: 'TEST_RESULT_NOTIFICATION',
        candidateEmail: newAttempt.candidateEmail,
        candidateName: newAttempt.candidateName,
        details: {
          testTitle: newAttempt.testTitle,
          subject: testPaper?.subject,
          scoreObtained: newAttempt.scoreObtained,
          totalMarks: newAttempt.totalMarks,
          scorePercentage: newAttempt.scorePercentage,
          correctCount: newAttempt.correctCount,
          wrongCount: newAttempt.wrongCount,
          unattemptedCount: newAttempt.unattemptedCount,
          timeTakenMinutes: newAttempt.timeTakenMinutes,
          submittedAt: newAttempt.submittedAt,
          registrationId: activeCandidate?.registrationId || 'RJ-CAND-2026',
          questions: testPaper?.questions,
          answers: newAttempt.answers,
          pdfBase64,
          pdfFilename,
        },
      });

      const updatedAttempt: TestAttempt = {
        ...initialAttemptToSave,
        emailSent: true,
      };

      setAttempts((prev) => prev.map((a) => (a.id === updatedAttempt.id ? updatedAttempt : a)));
      await saveAttemptToFirestore(updatedAttempt);

      setActiveViewingResult((prev) =>
        prev && prev.attempt.id === updatedAttempt.id
          ? { ...prev, attempt: updatedAttempt }
          : prev
      );

      const log: EmailLog = {
        id: `log-${Date.now()}`,
        toEmail: newAttempt.candidateEmail,
        toName: newAttempt.candidateName,
        type: 'TEST_RESULT_NOTIFICATION',
        subject: `📊 Assessment Report PDF: ${newAttempt.testTitle} (${newAttempt.scorePercentage}%)`,
        sentAt: new Date().toISOString(),
        status: (res.sentRealEmail || res.smtpMessageId || res.etherealPreviewUrl) ? 'SENT' : 'SIMULATED',
        previewUrl: res.etherealPreviewUrl || undefined,
      };
      setEmailLogs((prev) => [log, ...prev]);
      await saveEmailLogToFirestore(log);
    } catch (e) {
      console.warn('Scorecard email logged.');
    }
  };

  // Login Handler
  const handleAdminLogin = () => {
    setRole('ADMIN');
    setActiveCandidate(undefined);
    setIsAuthenticated(true);
    setActiveTab('analytics');
    setActiveTakingTest(null);
    setActiveViewingResult(null);
  };

  const handleCandidateLogin = (cand: Candidate) => {
    setRole('CANDIDATE');
    setActiveCandidate(cand);
    setIsAuthenticated(true);
    // If registered strictly under typing test module, navigate to typing-test, otherwise default to available assessments
    const isTypingOnly = isCandidateTypingOnly(cand);
    setActiveTab(isTypingOnly ? 'typing-test' : 'my-tests');
    setActiveTakingTest(null);
    setActiveViewingResult(null);
  };

  // Guard: If candidate is not registered for typing test, automatically redirect away from typing-test
  useEffect(() => {
    if (role === 'CANDIDATE' && activeCandidate) {
      if (!isCandidateRegisteredForTyping(activeCandidate) && activeTab === 'typing-test') {
        setActiveTab('my-tests');
      }
    }
  }, [role, activeCandidate, activeTab]);

  const handleLogout = () => {
    setIsAuthenticated(false);
    setRole('ADMIN');
    setActiveCandidate(undefined);
    setActiveTab('analytics');
    setActiveTakingTest(null);
    setActiveViewingResult(null);
  };

  // Review existing attempt
  const handleReviewAttempt = (attempt: TestAttempt) => {
    const testPaper = tests.find((t) => t.id === attempt.testId);
    if (testPaper) {
      setActiveViewingResult({
        attempt,
        test: testPaper,
      });
    }
  };

  // Request scorecard email manually
  const handleRequestEmailResult = async (attempt: TestAttempt) => {
    const testPaper = tests.find((t) => t.id === attempt.testId);
    let pdfBase64: string | undefined = undefined;
    const cleanCandName = (attempt.candidateName || 'Candidate').replace(/[^a-zA-Z0-9]/g, '_');
    const cleanTestTitle = (attempt.testTitle || 'Assessment').replace(/[^a-zA-Z0-9]/g, '_');
    const pdfFilename = `Assessment_Report_${cleanCandName}_${cleanTestTitle}.pdf`;

    try {
      const pdfDoc = createSubmissionPdfDocument({
        candidateName: attempt.candidateName,
        candidateEmail: attempt.candidateEmail,
        registrationId: activeCandidate?.registrationId || 'RJ-CAND-2026',
        block: attempt.block,
        testTitle: attempt.testTitle,
        subject: testPaper?.subject,
        scoreObtained: attempt.scoreObtained,
        totalMarks: attempt.totalMarks,
        scorePercentage: attempt.scorePercentage,
        correctCount: attempt.correctCount,
        wrongCount: attempt.wrongCount,
        unattemptedCount: attempt.unattemptedCount,
        timeTakenMinutes: attempt.timeTakenMinutes,
        submittedAt: attempt.submittedAt,
        questions: testPaper?.questions,
        answers: attempt.answers,
      });

      const dataUri = pdfDoc.output('datauristring');
      if (dataUri && dataUri.includes(',')) {
        pdfBase64 = dataUri.split(',')[1];
      }
    } catch (pdfErr) {
      console.warn('Could not generate client-side PDF for requested email:', pdfErr);
    }

    try {
      const res = await sendEmailAPI({
        type: 'TEST_RESULT_NOTIFICATION',
        candidateEmail: attempt.candidateEmail,
        candidateName: attempt.candidateName,
        details: {
          testTitle: attempt.testTitle,
          subject: testPaper?.subject,
          scoreObtained: attempt.scoreObtained,
          totalMarks: attempt.totalMarks,
          scorePercentage: attempt.scorePercentage,
          correctCount: attempt.correctCount,
          wrongCount: attempt.wrongCount,
          unattemptedCount: attempt.unattemptedCount,
          timeTakenMinutes: attempt.timeTakenMinutes,
          submittedAt: attempt.submittedAt,
          registrationId: activeCandidate?.registrationId || 'RJ-CAND-2026',
          questions: testPaper?.questions,
          answers: attempt.answers,
          block: attempt.block,
          pdfBase64,
          pdfFilename,
        },
      });

      const updatedAttempt: TestAttempt = {
        ...attempt,
        emailSent: true,
      };

      setAttempts((prev) => prev.map((a) => (a.id === updatedAttempt.id ? updatedAttempt : a)));
      await saveAttemptToFirestore(updatedAttempt);

      setActiveViewingResult((prev) =>
        prev && prev.attempt.id === updatedAttempt.id
          ? { ...prev, attempt: updatedAttempt }
          : prev
      );

      const log: EmailLog = {
        id: `log-${Date.now()}`,
        toEmail: attempt.candidateEmail,
        toName: attempt.candidateName,
        type: 'TEST_RESULT_NOTIFICATION',
        subject: `📊 Assessment Report PDF: ${attempt.testTitle} (${attempt.scorePercentage}%)`,
        sentAt: new Date().toISOString(),
        status: (res.sentRealEmail || res.smtpMessageId || res.etherealPreviewUrl) ? 'SENT' : 'SIMULATED',
        previewUrl: res.etherealPreviewUrl || undefined,
      };
      setEmailLogs((prev) => [log, ...prev]);
      await saveEmailLogToFirestore(log);
    } catch (e) {
      console.warn('Email dispatch logged.');
    }
  };

  if (!isAuthenticated) {
    return (
      <>
        <PortalLoginPage
          candidates={candidates}
          tests={tests}
          onAdminLogin={handleAdminLogin}
          onCandidateLogin={(cand) => handleCandidateLogin(cand)}
          darkMode={darkMode}
          setDarkMode={setDarkMode}
          onLogEmail={(log) => setEmailLogs((prev) => [log, ...prev])}
          onOpenThemeModal={() => setIsThemeModalOpen(true)}
          onOpenDesktopModal={handleTriggerDesktopInstall}
          onOpenAndroidModal={handleTriggerAndroidInstall}
        />
        {/* Theme Selection & Style Gallery Modal */}
        <ThemePreviewModal
          isOpen={isThemeModalOpen}
          onClose={() => setIsThemeModalOpen(false)}
          currentThemeId={themeId}
          onSelectTheme={(newThemeId) => {
            setThemeId(newThemeId);
          }}
          darkMode={darkMode}
        />
        {/* Windows Desktop & .EXE Setup Modal */}
        <DesktopSetupModal
          isOpen={isDesktopModalOpen}
          onClose={() => setIsDesktopModalOpen(false)}
          deferredPrompt={deferredPrompt}
          setDeferredPrompt={setDeferredPrompt}
        />
        {/* Android App & Mobile Sync Modal */}
        <AndroidAppModal
          isOpen={isAndroidModalOpen}
          onClose={() => setIsAndroidModalOpen(false)}
          deferredPrompt={deferredPrompt}
          setDeferredPrompt={setDeferredPrompt}
        />
      </>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white font-sans transition-colors duration-200">
      {/* Top Navbar */}
      <Navbar
        darkMode={darkMode}
        setDarkMode={setDarkMode}
        role={role}
        candidate={activeCandidate}
        activeTab={activeTab}
        setActiveTab={(tab) => {
          setActiveTab(tab);
          setActiveTakingTest(null);
          setActiveViewingResult(null);
        }}
        onLogout={handleLogout}
        onOpenLogin={() => setShowLoginModal(true)}
        onOpenThemeModal={() => setIsThemeModalOpen(true)}
        onOpenDesktopModal={handleTriggerDesktopInstall}
        onOpenAndroidModal={handleTriggerAndroidInstall}
      />

      {/* Main Container Area */}
      <main className={`${activeTab === 'typing-test' ? 'w-full max-w-[1720px] px-2 sm:px-4 lg:px-6' : 'max-w-7xl px-4 sm:px-6 lg:px-8'} mx-auto pt-6`}>
        {/* Full-Screen Test Taking Mode */}
        {activeTakingTest && (role === 'CANDIDATE' || role === 'ADMIN') ? (
          <AssessmentRunner
            test={activeTakingTest}
            candidate={
              activeCandidate || {
                id: 'cand-admin-preview',
                registrationId: 'ADM-PREVIEW',
                name: 'Administrator Preview Candidate',
                email: 'admin@rajsamand.gov.in',
                phone: '+91 98000 00000',
                block: 'Rajsamand',
                category: 'General',
                activeStatus: true,
                password: 'pass',
                createdAt: new Date().toISOString(),
              }
            }
            onSubmitTest={handleSubmitTestAttempt}
            onCancel={() => setActiveTakingTest(null)}
          />
        ) : activeViewingResult ? (
          /* Result & Solution Review Screen */
          <TestResultView
            attempt={activeViewingResult.attempt}
            test={activeViewingResult.test}
            onReturnToDashboard={() => setActiveViewingResult(null)}
            onOpenReportModal={() => {
              const cand = candidates.find((c) => c.id === activeViewingResult.attempt.candidateId) || {
                id: activeViewingResult.attempt.candidateId,
                registrationId: 'RJ-2026-REG',
                name: activeViewingResult.attempt.candidateName,
                email: activeViewingResult.attempt.candidateEmail,
                phone: '+91 98290 00000',
                block: activeViewingResult.attempt.block,
                category: 'General',
                activeStatus: true,
                password: 'pass',
                createdAt: new Date().toISOString(),
              };
              setSelectedReportCandidate(cand);
            }}
          />
        ) : role === 'ADMIN' ? (
          /* Administrator Tab Views */
          <>
            {activeTab === 'analytics' && (
              <AdminDashboard
                candidates={candidates}
                tests={tests}
                attempts={attempts}
                onNavigateToUpload={() => {
                  setEditingTest(null);
                  setActiveTab('upload-paper');
                }}
                onNavigateToCandidates={() => setActiveTab('candidates')}
                onSelectCandidateForReport={(cand) => setSelectedReportCandidate(cand)}
                onEditTest={(testToEdit) => {
                  setEditingTest(testToEdit);
                  setActiveTab('upload-paper');
                }}
                onDeleteTest={handleDeleteTest}
                onResetData={handleResetData}
              />
            )}

            {activeTab === 'published-tests' && (
              <PublishedTestPapersView
                tests={tests}
                attempts={attempts}
                candidates={candidates}
                onNavigateToUpload={() => {
                  setEditingTest(null);
                  setActiveTab('upload-paper');
                }}
                onEditTest={(testToEdit) => {
                  setEditingTest(testToEdit);
                  setActiveTab('upload-paper');
                }}
                onDeleteTest={handleDeleteTest}
              />
            )}

            {activeTab === 'upload-paper' && (
              <TestUploadSection
                onPublishTest={handlePublishTest}
                candidateCount={candidates.length}
                candidates={candidates}
                editingTest={editingTest}
                onCancelEdit={() => setEditingTest(null)}
                onDeleteTest={handleDeleteTest}
              />
            )}

            {activeTab === 'candidates' && (
              <CandidateManagement
                candidates={candidates}
                onAddCandidate={handleAddCandidate}
                onUpdateCandidate={handleUpdateCandidate}
                onDeleteCandidate={handleDeleteCandidate}
                onToggleStatus={handleToggleCandidateStatus}
                onSelectCandidateForReport={(cand) => setSelectedReportCandidate(cand)}
                onLogEmailSent={async (log) => {
                  setEmailLogs((prev) => [log, ...prev]);
                  await saveEmailLogToFirestore(log);
                }}
              />
            )}

            {activeTab === 'email-logs' && <EmailLogView logs={emailLogs} candidates={candidates} />}

            {activeTab === 'typing-test' && (
              <TypingTestSection
                role={role}
                activeCandidate={activeCandidate}
                candidates={candidates}
                tests={typingTests}
                attempts={typingAttempts}
                onSaveTest={handleSaveTypingTest}
                onDeleteTest={handleDeleteTypingTest}
                onSaveAttempt={handleSaveTypingAttempt}
                onDeleteAttempt={handleDeleteTypingAttempt}
                onSaveCandidate={handleAddCandidate}
                onDeleteCandidate={handleDeleteCandidate}
                onToggleCandidateStatus={handleToggleCandidateStatus}
              />
            )}
          </>
        ) : (
          /* Candidate Portal View */
          activeCandidate && (
            activeTab === 'typing-test' && isCandidateRegisteredForTyping(activeCandidate) ? (
              <TypingTestSection
                role={role}
                activeCandidate={activeCandidate}
                candidates={candidates}
                tests={typingTests}
                attempts={typingAttempts}
                onSaveTest={handleSaveTypingTest}
                onDeleteTest={handleDeleteTypingTest}
                onSaveAttempt={handleSaveTypingAttempt}
                onDeleteAttempt={handleDeleteTypingAttempt}
                onSaveCandidate={handleAddCandidate}
                onDeleteCandidate={handleDeleteCandidate}
                onToggleCandidateStatus={handleToggleCandidateStatus}
              />
            ) : (
              <CandidatePortal
                candidate={activeCandidate}
                tests={tests}
                attempts={attempts}
                typingTests={typingTests}
                typingAttempts={typingAttempts}
                onStartTest={(test) => setActiveTakingTest(test)}
                onReviewAttempt={handleReviewAttempt}
                onRequestEmailResult={handleRequestEmailResult}
                activeTab={activeTab === 'typing-test' ? 'my-tests' : activeTab}
                setActiveTab={setActiveTab}
              />
            )
          )
        )}
      </main>

      {/* Official Footer */}
      <footer className="w-full bg-slate-100 dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 py-4 px-4 text-center text-xs text-slate-500 dark:text-slate-400 mt-auto">
        <div className="max-w-7xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-2">
          <span>
            © 2026 District Administration Rajsamand, Rajasthan • Automated Evaluation System by DoIT&C Rajsamand
          </span>
          <span className="text-[11px] text-slate-400 dark:text-slate-500">
            Government of Rajasthan
          </span>
        </div>
      </footer>

      {/* Progress Report Modal */}
      {selectedReportCandidate && (
        <ProgressReportModal
          candidate={selectedReportCandidate}
          attempts={attempts}
          onClose={() => setSelectedReportCandidate(null)}
        />
      )}

      {/* Portal Login Dialog */}
      {showLoginModal && (
        <PortalLoginPage
          candidates={candidates}
          tests={tests}
          onAdminLogin={() => {
            handleAdminLogin();
            setShowLoginModal(false);
          }}
          onCandidateLogin={(cand) => {
            handleCandidateLogin(cand);
            setShowLoginModal(false);
          }}
          darkMode={darkMode}
          setDarkMode={setDarkMode}
          onLogEmail={(log) => setEmailLogs((prev) => [log, ...prev])}
          onOpenThemeModal={() => setIsThemeModalOpen(true)}
        />
      )}
      {/* Theme Selection & Style Gallery Modal */}
      <ThemePreviewModal
        isOpen={isThemeModalOpen}
        onClose={() => setIsThemeModalOpen(false)}
        currentThemeId={themeId}
        onSelectTheme={(newThemeId) => {
          setThemeId(newThemeId);
        }}
        darkMode={darkMode}
      />
      {/* Windows Desktop & .EXE Setup Modal */}
      <DesktopSetupModal
        isOpen={isDesktopModalOpen}
        onClose={() => setIsDesktopModalOpen(false)}
        deferredPrompt={deferredPrompt}
        setDeferredPrompt={setDeferredPrompt}
      />
      {/* Android App & Mobile Sync Modal */}
      <AndroidAppModal
        isOpen={isAndroidModalOpen}
        onClose={() => setIsAndroidModalOpen(false)}
        deferredPrompt={deferredPrompt}
        setDeferredPrompt={setDeferredPrompt}
      />
    </div>
  );
}
