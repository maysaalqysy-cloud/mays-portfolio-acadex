import PDFDocument from 'pdfkit';
import { store, saveStore } from './store.ts';

export function searchCoursesAndSections(keyword: string = '') {
  const raw = String(keyword || '').trim().toLowerCase();
  const showAllWords = ['', 'الكل', 'كل', 'جميع', 'دورات', 'الدورات', 'all', 'courses'];
  const q = showAllWords.includes(raw) ? '' : raw;

  const matches = store.sections
    .map((sec) => {
      const course = store.courses.find((c) => c.code === sec.course_code);
      if (!course) return null;
      return {
        section_id: sec.section_id,
        course_code: sec.course_code,
        title: course.title,
        track_name: course.track_name,
        level: course.level,
        duration_weeks: course.duration_weeks,
        fee_jod: course.fee_jod,
        certificate_type: course.certificate_type,
        section_name: sec.section_name,
        instructor: sec.instructor,
        training_mode: sec.training_mode,
        days_time: sec.days_time,
        room: sec.room,
        total_seats: sec.total_seats,
        available_seats: sec.available_seats,
      };
    })
    .filter((row): row is NonNullable<typeof row> => {
      if (!row) return false;
      if (!q) return true;
      return (
        row.title.toLowerCase().includes(q) ||
        row.course_code.toLowerCase().includes(q) ||
        row.track_name.toLowerCase().includes(q) ||
        row.level.toLowerCase().includes(q) ||
        row.section_name.toLowerCase().includes(q) ||
        row.training_mode.toLowerCase().includes(q) ||
        row.instructor.toLowerCase().includes(q) ||
        row.days_time.toLowerCase().includes(q) ||
        row.room.toLowerCase().includes(q)
      );
    });

  return {
    matches_count: matches.length,
    sections: matches,
  };
}

export function getStudentProfile(studentCode: string) {
  const normalizedCode = String(studentCode || '').trim().toUpperCase();
  const student = store.students.find((s) => s.student_code === normalizedCode);
  if (!student) {
    return {
      ok: false,
      reason: `لم يتم العثور على المتدرب ${studentCode}. الأكواد المتوفرة: ${store.students.map((s) => s.student_code).join(', ')}`,
    };
  }

  const enrolledSection = student.enrolled_section_id
    ? store.sections.find((s) => s.section_id === student.enrolled_section_id)
    : undefined;
  const enrolledCourse = enrolledSection
    ? store.courses.find((c) => c.code === enrolledSection.course_code)
    : undefined;
  const studentApprovals = store.approvals.filter((a) => a.student_code === normalizedCode);
  const studentEnrollments = store.enrollments.filter((e) => e.student_code === normalizedCode);

  return {
    ok: true,
    student: { ...student },
    enrolled_section: enrolledSection
      ? { ...enrolledSection, course_title: enrolledCourse?.title ?? '' }
      : null,
    approvals: studentApprovals,
    enrollments: studentEnrollments,
  };
}

export function getAcademyOverview() {
  const totalAvailableSeats = store.sections.reduce((sum, s) => sum + s.available_seats, 0);
  return {
    academy_name: store.settings.academy_name,
    academy_policy: store.settings.academy_policy,
    courses_count: store.courses.length,
    sections_count: store.sections.length,
    total_available_seats: totalAvailableSeats,
    students_count: store.students.length,
    pending_approvals: store.approvals.filter((a) => a.status === 'PENDING'),
    confirmed_enrollments: store.enrollments,
    courses: store.courses,
  };
}

export function checkStudentStatusAndClash(studentCode: string, targetSectionId: number) {
  const normalizedCode = String(studentCode || '').trim().toUpperCase();
  const student = store.students.find((s) => s.student_code === normalizedCode);
  const secId = Number(targetSectionId);
  const sec = store.sections.find((s) => s.section_id === secId);
  const course = sec ? store.courses.find((c) => c.code === sec.course_code) : undefined;

  if (!student) {
    return {
      ok: false,
      reason: `لم يتم العثور على الطالب ${studentCode} في السجل الافتراضي.`,
    };
  }
  if (!sec || !course) {
    return {
      ok: false,
      reason: `لم يتم العثور على الشعبة رقم ${targetSectionId}.`,
    };
  }

  const hasSeat = sec.available_seats > 0;
  const atRisk =
    student.attendance_rate < 75.0 ||
    (student.total_assignments > 0 && student.completed_assignments / student.total_assignments < 0.6);

  return {
    ok: true,
    student: { ...student },
    section: {
      ...sec,
      title: course.title,
      fee_jod: course.fee_jod,
    },
    seat_available: hasSeat,
    student_at_academic_risk: atRisk,
  };
}

export function createApprovalRequest(
  requestType: string,
  studentCode: string,
  sectionId: number,
  proposedFeeJod: number,
  summaryAr: string,
) {
  const approvalId = store.nextIds.approval++;
  const normalizedCode = String(studentCode || '').trim().toUpperCase();

  store.approvals.unshift({
    approval_id: approvalId,
    request_type: String(requestType || 'ENROLLMENT'),
    student_code: normalizedCode,
    section_id: Number(sectionId),
    proposed_fee_jod: Number(proposedFeeJod),
    summary_ar: String(summaryAr || ''),
    status: 'PENDING',
    created_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
  });
  saveStore();

  return {
    approval_id: approvalId,
    status: 'PENDING',
    message: `تم إيقاف التنفيذ النهائي وإنشاء طلب الموافقة رقم #${approvalId} لمدير الأكاديمية.`,
  };
}

export function approveAndExecuteSafe(approvalId: number) {
  const appr = store.approvals.find((a) => a.approval_id === approvalId);
  if (!appr) {
    return { ok: false, error: 'طلب الموافقة غير موجود.' };
  }
  if (appr.status !== 'PENDING') {
    return { ok: false, error: `الطلب ليس معلقاً (الحالة الحالية: ${appr.status}).` };
  }

  const sec = store.sections.find((s) => s.section_id === appr.section_id);
  if (!sec || sec.available_seats <= 0) {
    return { ok: false, error: 'لا توجد مقاعد شاغرة متبقية في الشعبة.' };
  }

  appr.status = 'APPROVED';
  sec.available_seats -= 1;

  const student = store.students.find((s) => s.student_code === appr.student_code);
  if (student) {
    student.enrolled_section_id = appr.section_id;
  }

  const enrollmentId = store.nextIds.enrollment++;
  const receiptPath = `/api/receipts/${enrollmentId}/pdf`;

  store.enrollments.unshift({
    enrollment_id: enrollmentId,
    approval_id: approvalId,
    student_code: appr.student_code,
    section_id: appr.section_id,
    fee_jod: appr.proposed_fee_jod,
    receipt_path: receiptPath,
    created_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
  });
  saveStore();

  return {
    ok: true,
    approval_id: approvalId,
    enrollment_id: enrollmentId,
    student_code: appr.student_code,
    section_name: sec.section_name,
    remaining_seats: sec.available_seats,
    receipt_pdf: receiptPath,
  };
}

export async function generateEnrollmentPdfBuffer(enrollmentId: number): Promise<Buffer | null> {
  const enrollment = store.enrollments.find((e) => e.enrollment_id === enrollmentId);
  if (!enrollment) return null;

  const sec = store.sections.find((s) => s.section_id === enrollment.section_id);
  const course = sec ? store.courses.find((c) => c.code === sec.course_code) : undefined;

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.font('Helvetica-Bold').fontSize(16).text('ACADEX - Official Enrollment & Schedule Confirmation', 50, 60);

    const lines = [
      `Approval Reference ID: #${enrollment.approval_id}`,
      `Issued At: ${enrollment.created_at}`,
      `Student ID (Synthetic): ${enrollment.student_code}`,
      `Course Code: ${sec?.course_code ?? 'N/A'}`,
      `Course Title: ${course?.title ?? 'N/A'}`,
      `Section: ${sec?.section_name ?? 'N/A'}`,
      `Schedule: ${sec?.days_time ?? 'N/A'}`,
      `Room: ${sec?.room ?? 'N/A'}`,
      `Approved Fee (JOD): ${enrollment.fee_jod.toFixed(2)}`,
      'Status: APPROVED BY ADMIN & RECORDED IN DATABASE',
    ];

    doc.font('Helvetica').fontSize(11);
    let y = 105;
    for (const line of lines) {
      doc.text(line, 50, y);
      y += 24;
    }

    doc.end();
  });
}
