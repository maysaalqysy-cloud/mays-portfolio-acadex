export interface UserSession {
  username: string;
  role: 'admin' | 'student';
  email: string;
}

export interface Course {
  course_id: number;
  code: string;
  title: string;
  level: string;
  fee_jod: number;
  duration_weeks: number;
  track_name: string;
  certificate_type: string;
}

export interface JoinedSection {
  section_id: number;
  course_code: string;
  course_title: string;
  track_name: string;
  duration_weeks: number;
  level: string;
  fee_jod: number;
  certificate_type: string;
  section_name: string;
  instructor: string;
  training_mode: string;
  days_time: string;
  room: string;
  available_seats: number;
  total_seats: number;
}

export interface Student {
  student_id: number;
  student_code: string;
  display_label: string;
  academic_track: string;
  attendance_rate: number;
  completed_assignments: number;
  total_assignments: number;
  enrolled_section_id: number | null;
  student_category: string;
  track_or_major: string;
  course_goal: string;
  payment_status: string;
}

export interface Approval {
  approval_id: number;
  request_type: string;
  student_code: string;
  section_id: number;
  proposed_fee_jod: number;
  summary_ar: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  created_at: string;
}

export interface Enrollment {
  enrollment_id: number;
  approval_id: number;
  student_code: string;
  section_id: number;
  fee_jod: number;
  receipt_path: string;
  created_at: string;
}

export interface ToolLogEntry {
  tool?: string;
  args?: Record<string, unknown>;
  output?: unknown;
  api_error?: string;
}

export interface GroundingSource {
  title: string;
  uri: string;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  logs: ToolLogEntry[];
  sources?: GroundingSource[];
  searchQueries?: string[];
}

export interface MenuLabels {
  tab1: string;
  admin_chat: string;
  tab3: string;
  tab_plan: string;
  tab2: string;
  tab4: string;
  tab5: string;
}

export interface AcademySettings {
  academy_name: string;
  academy_policy: string;
  menu_labels: MenuLabels;
}

export interface AppStatePayload {
  courses: Course[];
  sections: JoinedSection[];
  students: Student[];
  approvals: Approval[];
  enrollments: Enrollment[];
  savedCourses: string[];
  settings: AcademySettings;
  chatMessages: ChatMessage[];
}
