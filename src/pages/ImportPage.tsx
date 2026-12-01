import React, { useState, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  UploadIcon,
  ShieldCheckIcon,
  ArrowRightIcon,
  FileTextIcon,
  CheckCircleIcon,
  SparklesIcon,
  AlertCircleIcon,
  PlusIcon,
  XIcon,
} from '../components/common/Icons';
import { Button } from '../components/common/Button';
import { Badge } from '../components/common/Badge';
import { Card } from '../components/common/Card';
import type { CVData, ExperienceItem, EducationItem, ProjectItem, CertificationItem } from '../types/cv';
import { generateStableId } from '../types/cv';
import { TEMPLATES_REGISTRY } from '../data/templates';
import type { ParseWarning, ImportFormat } from '../utils/importers';
import {
  extractWithGeminiAI,
  GEMINI_MODEL_ID,
} from '../utils/ai/geminiClient';
import type { ExtractionExecutionMode } from '../utils/ai/types';
import './ImportPage.css';

const STORAGE_KEY = 'cvforge_active_document';
const MAX_FILE_SIZE = 15 * 1024 * 1024; // 15 MB
const ACCEPTED_EXTENSIONS = ['.pdf', '.docx', '.json', '.txt', '.jpg', '.jpeg', '.png'];

export interface UploadedDocEntry {
  id: string;
  file: File;
  name: string;
  size: number;
  format: ImportFormat;
  status: 'pending' | 'extracting' | 'success' | 'error';
  error?: string;
  category?: string;
}

export interface StagedFileEntry {
  id: string;
  file: File;
  categoryId: string;
  categoryName: string;
  name: string;
  size: number;
  format: ImportFormat;
}

interface DocCategoryConfig {
  id: string;
  name: string;
  description: string;
}

const PRIMARY_CATEGORIES: DocCategoryConfig[] = [
  {
    id: 'resume',
    name: 'Existing CV / Resume',
    description: 'Your current or previous resume.',
  },
  {
    id: 'experience',
    name: 'Work Experience',
    description: 'Experience letters, employment records or job details.',
  },
  {
    id: 'education',
    name: 'Education Documents',
    description: 'Degree certificates, academic records or marksheets.',
  },
  {
    id: 'certificates',
    name: 'Certificates',
    description: 'Professional certifications and course certificates.',
  },
  {
    id: 'projects',
    name: 'Projects & Achievements',
    description: 'Project details, portfolios or achievement records.',
  },
];

const OTHER_CATEGORY: DocCategoryConfig = {
  id: 'other',
  name: 'Other Supporting Documents',
  description: 'Any additional relevant documents that do not fit the categories above.',
};

export const ImportPage: React.FC = () => {
  const navigate = useNavigate();
  const addMoreInputRef = useRef<HTMLInputElement | null>(null);

  // Staged files waiting to be processed
  const [stagedFiles, setStagedFiles] = useState<StagedFileEntry[]>([]);

  // Page state
  const [step, setStep] = useState<'upload' | 'review'>('upload');
  const [dragActive, setDragActive] = useState(false);
  const [isExtracting, setIsExtracting] = useState(false);
  const [extractingStatus, setExtractingStatus] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploadedDocs, setUploadedDocs] = useState<UploadedDocEntry[]>([]);
  const [error, setError] = useState<{ title: string; description: string } | null>(null);
  const [warnings, setWarnings] = useState<ParseWarning[]>([]);
  const [detectedFormat, setDetectedFormat] = useState<ImportFormat>('txt');

  // AI Extraction state
  const [useAIExtraction, setUseAIExtraction] = useState<boolean>(true);
  const [extractionMode, setExtractionMode] = useState<ExtractionExecutionMode>('gemini-ai');

  // Review state
  const [reviewCV, setReviewCV] = useState<CVData | null>(null);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('silicon-modern');
  const [newSkillInput, setNewSkillInput] = useState<string>('');

  const formatFileSize = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  /**
   * Validates and stages newly selected files under a category.
   */
  const stageFilesForCategory = (files: File[], category: DocCategoryConfig) => {
    setError(null);
    const newStaged: StagedFileEntry[] = [];

    for (const file of files) {
      // Size check
      if (file.size > MAX_FILE_SIZE) {
        setError({
          title: 'File Size Limit Exceeded',
          description: `"${file.name}" is ${(file.size / (1024 * 1024)).toFixed(1)} MB, which exceeds the 15 MB limit.`,
        });
        continue;
      }

      // Extension check
      const ext = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
      if (!ACCEPTED_EXTENSIONS.includes(ext)) {
        setError({
          title: 'Unsupported File Format',
          description: `"${file.name}" is not supported. Please upload PDF, Word (DOCX), JSON, TXT, or Image (JPG, PNG).`,
        });
        continue;
      }

      // Duplicate check: avoid adding the exact same file in the same category
      const isDuplicate = stagedFiles.some(
        (sf) =>
          sf.categoryId === category.id &&
          sf.name === file.name &&
          sf.size === file.size &&
          sf.file.lastModified === file.lastModified
      );

      if (!isDuplicate) {
        const cleanFormat = ext.replace('.', '') as ImportFormat;
        newStaged.push({
          id: generateStableId('staged'),
          file,
          categoryId: category.id,
          categoryName: category.name,
          name: file.name,
          size: file.size,
          format: (['pdf', 'docx', 'json', 'txt', 'jpg', 'jpeg', 'png'].includes(cleanFormat) ? cleanFormat : 'txt') as ImportFormat,
        });
      }
    }

    if (newStaged.length > 0) {
      setStagedFiles((prev) => [...prev, ...newStaged]);
    }
  };

  /**
   * Removes an individual staged file prior to continuing.
   */
  const removeStagedFile = (id: string) => {
    setStagedFiles((prev) => prev.filter((item) => item.id !== id));
  };

  // A batch result describes the entire selected set. Replace it atomically
  // only after a successful import, including when adding or removing a file.
  const processFiles = async (files: File[], fileCategories?: string[]) => {
    if (!files.length || isExtracting) return;
    setError(null);
    setIsExtracting(true);
    setExtractingStatus('Reading selected documents...');
    try {
      const result = await extractWithGeminiAI(files, {
        preferAI: useAIExtraction,
        hybridLocalFirst: false,
        fileCategories,
        onProgress: setExtractingStatus,
      });
      if (!result.success) {
        setError({
          title: 'Document extraction failed',
          description: result.error || result.warnings.at(-1)?.message || 'No readable CV fields found.',
        });
        return;
      }
      const entries: UploadedDocEntry[] = files.map((file, index) => {
        const doc = result.processedDocuments[index];
        return {
          id: generateStableId('doc'), file, name: file.name, size: file.size,
          format: file.name.split('.').pop()!.toLowerCase() as ImportFormat,
          status: doc?.status === 'success' ? 'success' : 'error',
          error: doc?.error, category: fileCategories?.[index] || doc?.documentType,
        };
      });
      setUploadedDocs(entries);
      setSelectedFile(files[0]);
      setDetectedFormat(entries[0].format);
      setReviewCV(result.cvData);
      setSelectedTemplateId(result.cvData.templateId || 'silicon-modern');
      setWarnings(result.warnings);
      setExtractionMode(result.mode);
      setStep('review');
    } catch (err) {
      setError({ title: 'Document extraction failed', description: err instanceof Error ? err.message : String(err) });
    } finally {
      setIsExtracting(false);
    }
  };

  const removeDocument = (id: string) => {
    const remaining = uploadedDocs.filter(doc => doc.id !== id);
    if (remaining.length) {
      void processFiles(
        remaining.map(doc => doc.file),
        remaining.map(doc => doc.category || 'other')
      );
      return;
    }
    setUploadedDocs([]);
    setStagedFiles([]);
    setReviewCV(null);
    setSelectedFile(null);
    setWarnings([]);
    setError(null);
    setStep('upload');
  };

  const handleDrag = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === 'dragenter' || e.type === 'dragover') {
      setDragActive(true);
    } else if (e.type === 'dragleave') {
      setDragActive(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      stageFilesForCategory(Array.from(e.dataTransfer.files), OTHER_CATEGORY);
    }
  };

  const handleAddMoreChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      const added = Array.from(e.target.files);
      void processFiles(
        [...uploadedDocs.map(doc => doc.file), ...added],
        [...uploadedDocs.map(doc => doc.category || 'other'), ...added.map(() => 'other')]
      );
    }
    e.target.value = '';
  };

  // Review Screen Item Handlers
  const updatePersonalInfo = (field: keyof CVData['personal'], value: string) => {
    if (!reviewCV) return;
    setReviewCV({
      ...reviewCV,
      personal: {
        ...reviewCV.personal,
        [field]: value,
      },
    });
  };

  const updateSummary = (value: string) => {
    if (!reviewCV) return;
    setReviewCV({
      ...reviewCV,
      summary: value.startsWith('<p>') ? value : `<p>${value}</p>`,
    });
  };

  const updateExperienceItem = (id: string, updates: Partial<ExperienceItem>) => {
    if (!reviewCV) return;
    setReviewCV({
      ...reviewCV,
      experience: reviewCV.experience.map((it) => (it.id === id ? { ...it, ...updates } : it)),
    });
  };

  const removeExperienceItem = (id: string) => {
    if (!reviewCV) return;
    setReviewCV({
      ...reviewCV,
      experience: reviewCV.experience.filter((it) => it.id !== id),
    });
  };

  const addExperienceItem = () => {
    if (!reviewCV) return;
    const newItem: ExperienceItem = {
      id: generateStableId('exp'),
      title: 'New Position',
      company: 'Company Name',
      startDate: '2023',
      endDate: 'Present',
      bullets: ['Key achievement or responsibility'],
      description: '',
    };
    setReviewCV({
      ...reviewCV,
      experience: [...reviewCV.experience, newItem],
    });
  };

  const updateEducationItem = (id: string, updates: Partial<EducationItem>) => {
    if (!reviewCV) return;
    setReviewCV({
      ...reviewCV,
      education: reviewCV.education.map((it) => (it.id === id ? { ...it, ...updates } : it)),
    });
  };

  const removeEducationItem = (id: string) => {
    if (!reviewCV) return;
    setReviewCV({
      ...reviewCV,
      education: reviewCV.education.filter((it) => it.id !== id),
    });
  };

  const addEducationItem = () => {
    if (!reviewCV) return;
    const newItem: EducationItem = {
      id: generateStableId('edu'),
      degree: 'Degree / Major',
      school: 'University or College',
      endDate: '2024',
    };
    setReviewCV({
      ...reviewCV,
      education: [...reviewCV.education, newItem],
    });
  };

  const removeSkill = (skillToRemove: string) => {
    if (!reviewCV) return;
    setReviewCV({
      ...reviewCV,
      skills: reviewCV.skills.filter((s) => s !== skillToRemove),
    });
  };

  const addSkill = () => {
    if (!reviewCV || !newSkillInput.trim()) return;
    const trimmed = newSkillInput.trim();
    if (!reviewCV.skills.includes(trimmed)) {
      setReviewCV({
        ...reviewCV,
        skills: [...reviewCV.skills, trimmed],
      });
    }
    setNewSkillInput('');
  };

  const addProjectItem = () => {
    if (!reviewCV) return;
    const newItem: ProjectItem = {
      id: generateStableId('proj'),
      title: 'New Project',
      subtitle: '',
      description: '',
    };
    setReviewCV({
      ...reviewCV,
      projects: [...reviewCV.projects, newItem],
    });
  };

  const updateProjectItem = (id: string, updates: Partial<ProjectItem>) => {
    if (!reviewCV) return;
    setReviewCV({
      ...reviewCV,
      projects: reviewCV.projects.map((it) => (it.id === id ? { ...it, ...updates } : it)),
    });
  };

  const removeProjectItem = (id: string) => {
    if (!reviewCV) return;
    setReviewCV({
      ...reviewCV,
      projects: reviewCV.projects.filter((it) => it.id !== id),
    });
  };

  const addCertificationItem = () => {
    if (!reviewCV) return;
    const newItem: CertificationItem = {
      id: generateStableId('cert'),
      name: 'New Certification',
      issuer: '',
      date: '',
    };
    setReviewCV({
      ...reviewCV,
      certifications: [...reviewCV.certifications, newItem],
    });
  };

  const updateCertificationItem = (id: string, updates: Partial<CertificationItem>) => {
    if (!reviewCV) return;
    setReviewCV({
      ...reviewCV,
      certifications: reviewCV.certifications.map((it) => (it.id === id ? { ...it, ...updates } : it)),
    });
  };

  const removeCertificationItem = (id: string) => {
    if (!reviewCV) return;
    setReviewCV({
      ...reviewCV,
      certifications: reviewCV.certifications.filter((it) => it.id !== id),
    });
  };

  // Final Action: Save to localStorage and open existing EditorPage
  const handleApplyAndOpenEditor = () => {
    if (!reviewCV) return;

    const finalCVData: CVData = {
      ...reviewCV,
      templateId: selectedTemplateId,
      updatedAt: new Date().toISOString(),
    };

    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(finalCVData));
    } catch {
      // ignore storage errors
    }

    navigate(`/editor/${selectedTemplateId}`, {
      state: { importedData: finalCVData },
    });
  };

  // Trigger processing of staged documents
  const handleContinueWithStaged = () => {
    if (stagedFiles.length === 0 || isExtracting) return;
    const filesToProcess = stagedFiles.map((sf) => sf.file);
    const categories = stagedFiles.map((sf) => sf.categoryId);
    processFiles(filesToProcess, categories);
  };

  return (
    <div className="cv-import-page">
      <div className="container">
              {error && (
                <div className="cv-import-error-card" role="alert">
                  <AlertCircleIcon size={24} className="cv-import-error-icon" />
                  <div>
                    <div className="cv-import-error-title">{error.title}</div>
                    <p className="cv-import-error-desc">{error.description}</p>
                  </div>
                </div>
              )}

        {step === 'upload' ? (
          <>
            {/* Header */}
            <div className="cv-import-header">
              <Badge variant="accent" icon={<SparklesIcon size={14} />}>
                CVForge Extraction Engine 2.0
              </Badge>
              <h1 className="cv-import-title">Build your CV from documents</h1>
              <p className="cv-import-subtitle">
                Upload your existing resume and supporting documents. Select only the categories that apply to you.
              </p>

              {/* Engine Mode Toggle */}
              <div className="cv-engine-toggle-wrap">
                <button
                  type="button"
                  className={`cv-engine-toggle-btn ${useAIExtraction ? 'active' : ''}`}
                  onClick={() => setUseAIExtraction(true)}
                  aria-pressed={useAIExtraction}
                >
                  <SparklesIcon size={16} />
                  <span>AI Understanding — Gemini AI ({GEMINI_MODEL_ID})</span>
                  <span className="cv-engine-pill-ai">Recommended</span>
                </button>
                <button
                  type="button"
                  className={`cv-engine-toggle-btn ${!useAIExtraction ? 'active' : ''}`}
                  onClick={() => setUseAIExtraction(false)}
                  aria-pressed={!useAIExtraction}
                >
                  <ShieldCheckIcon size={16} />
                  <span>Local Deterministic Engine</span>
                  <span className="cv-engine-pill-local">Offline / Direct</span>
                </button>
              </div>
            </div>

            <div className="cv-import-content">
              {/* Error Alert Display */}
              {/* Extraction Progress Box if actively processing */}
              {isExtracting ? (
                <Card variant="default" padding="lg" className="cv-import-loading-box">
                  <div className="cv-spinner" />
                  <div className="cv-import-loading-text">{extractingStatus}</div>
                  <div className="cv-import-loading-hint">
                    {useAIExtraction
                      ? 'Sends all supported selected documents to Gemini AI for multimodal understanding (with local fallback if unavailable).'
                      : 'Local extraction processes files in your browser.'}
                  </div>
                </Card>
              ) : (
                <>
                  {/* Category-Based Upload Checklist */}
                  <Card variant="default" padding="lg" className="cv-category-checklist-card">
                    <div className="cv-checklist-header">
                      <h2 className="cv-checklist-title">Document Categories</h2>
                      <span className="cv-checklist-badge">All categories are optional</span>
                    </div>

                    <div className="cv-category-rows-list">
                      {PRIMARY_CATEGORIES.map((cat) => {
                        const count = stagedFiles.filter((f) => f.categoryId === cat.id).length;
                        return (
                          <div key={cat.id} className="cv-category-row">
                            <div className="cv-category-row__info">
                              <div className="cv-category-row__name-wrapper">
                                <h3 className="cv-category-row__name">{cat.name}</h3>
                                {count > 0 && (
                                  <span className="cv-category-count-badge">
                                    {count} {count === 1 ? 'file' : 'files'} selected
                                  </span>
                                )}
                              </div>
                              <p className="cv-category-row__desc">{cat.description}</p>
                            </div>

                            <div className="cv-category-row__action">
                              <label
                                htmlFor={`upload-${cat.id}`}
                                className="cv-category-upload-btn"
                                role="button"
                                tabIndex={0}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    document.getElementById(`upload-${cat.id}`)?.click();
                                  }
                                }}
                              >
                                <UploadIcon size={16} />
                                <span>Upload</span>
                              </label>
                              <input
                                id={`upload-${cat.id}`}
                                type="file"
                                className="cv-hidden-file-input"
                                accept=".pdf,.docx,.json,.txt,.jpg,.jpeg,.png"
                                multiple
                                onChange={(e) => {
                                  if (e.target.files && e.target.files.length > 0) {
                                    stageFilesForCategory(Array.from(e.target.files), cat);
                                  }
                                  e.target.value = '';
                                }}
                                aria-label={`Upload ${cat.name}`}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </Card>

                  {/* Section 3.3: Other Supporting Documents */}
                  <Card variant="default" padding="md" className="cv-other-documents-card">
                    <div className="cv-other-docs__row">
                      <div className="cv-other-docs__info">
                        <div className="cv-category-row__name-wrapper">
                          <h3 className="cv-other-docs__title">{OTHER_CATEGORY.name}</h3>
                          {stagedFiles.filter((f) => f.categoryId === OTHER_CATEGORY.id).length > 0 && (
                            <span className="cv-category-count-badge">
                              {stagedFiles.filter((f) => f.categoryId === OTHER_CATEGORY.id).length} selected
                            </span>
                          )}
                        </div>
                        <p className="cv-other-docs__desc">{OTHER_CATEGORY.description}</p>
                      </div>

                      <div className="cv-other-docs__action">
                        <label
                          htmlFor="upload-other-docs"
                          className="cv-category-upload-btn cv-category-upload-btn--secondary"
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              document.getElementById('upload-other-docs')?.click();
                            }
                          }}
                        >
                          <UploadIcon size={16} />
                          <span>Upload</span>
                        </label>
                        <input
                          id="upload-other-docs"
                          type="file"
                          className="cv-hidden-file-input"
                          accept=".pdf,.docx,.json,.txt,.jpg,.jpeg,.png"
                          multiple
                          onChange={(e) => {
                            if (e.target.files && e.target.files.length > 0) {
                              stageFilesForCategory(Array.from(e.target.files), OTHER_CATEGORY);
                            }
                            e.target.value = '';
                          }}
                          aria-label={`Upload ${OTHER_CATEGORY.name}`}
                        />
                      </div>
                    </div>
                  </Card>

                  {/* Section 3.6: Subtle Secondary Drag-and-Drop Area */}
                  <div
                    className={`cv-subtle-dropzone ${dragActive ? 'cv-subtle-dropzone--active' : ''}`}
                    onDragEnter={handleDrag}
                    onDragLeave={handleDrag}
                    onDragOver={handleDrag}
                    onDrop={handleDrop}
                  >
                    <UploadIcon size={18} className="cv-subtle-dropzone__icon" />
                    <span className="cv-subtle-dropzone__text">
                      Optional: You can also drag and drop files here anytime (PDF, DOCX, TXT, JSON up to 15 MB)
                    </span>
                  </div>

                  {/* Section 3.4: Selected Document List */}
                  <Card variant="default" padding="lg" className="cv-selected-docs-card">
                    <div className="cv-selected-docs-header">
                      <div>
                        <h2 className="cv-selected-docs-title">
                          Selected Documents ({stagedFiles.length})
                        </h2>
                        <p className="cv-selected-docs-desc">
                          {stagedFiles.length === 0
                            ? 'No documents selected yet. Upload files from any category above.'
                            : 'Review your selected documents before continuing to the CV preview.'}
                        </p>
                      </div>
                      {stagedFiles.length > 0 && (
                        <button
                          type="button"
                          className="cv-clear-all-btn"
                          onClick={() => setStagedFiles([])}
                          aria-label="Clear all selected files"
                        >
                          Clear all
                        </button>
                      )}
                    </div>

                    {stagedFiles.length > 0 ? (
                      <div className="cv-staged-files-list">
                        {stagedFiles.map((sf) => (
                          <div key={sf.id} className="cv-staged-file-item">
                            <FileTextIcon size={20} className="cv-staged-file__icon" />
                            <div className="cv-staged-file__details">
                              <span className="cv-staged-file__name" title={sf.name}>
                                {sf.name}
                              </span>
                              <div className="cv-staged-file__meta">
                                <span className="cv-staged-file__category">{sf.categoryName}</span>
                                <span className="cv-staged-file__dot">•</span>
                                <span className="cv-staged-file__format">{sf.format.toUpperCase()}</span>
                                <span className="cv-staged-file__dot">•</span>
                                <span className="cv-staged-file__size">{formatFileSize(sf.size)}</span>
                              </div>
                            </div>
                            <button
                              type="button"
                              className="cv-staged-file__remove-btn"
                              onClick={() => removeStagedFile(sf.id)}
                              aria-label={`Remove ${sf.name}`}
                              title={`Remove ${sf.name}`}
                            >
                              <XIcon size={16} />
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="cv-staged-empty-box">
                        <FileTextIcon size={28} className="cv-staged-empty-icon" />
                        <span>Select one or more documents above to begin.</span>
                      </div>
                    )}

                    {/* Section 3.5: Processing Action Button */}
                    <div className="cv-continue-action-bar">
                      <Button
                        type="button"
                        variant="primary"
                        size="lg"
                        disabled={stagedFiles.length === 0 || isExtracting}
                        onClick={handleContinueWithStaged}
                        rightIcon={<ArrowRightIcon size={18} />}
                      >
                        {isExtracting ? 'Extracting...' : 'Continue with selected documents'}
                      </Button>
                    </div>
                  </Card>

                  {/* Formats Strip */}
                  <div className="cv-import-formats-strip">
                    <span className="cv-format-badge">.PDF (PDF.js + OCR)</span>
                    <span className="cv-format-badge">.DOCX (Mammoth.js)</span>
                    <span className="cv-format-badge">.JSON (Structured Resume)</span>
                    <span className="cv-format-badge">Plain Text (.TXT)</span>
                    <span className="cv-format-badge">Images (.JPG, .PNG)</span>
                  </div>
                </>
              )}

              {/* Privacy & Security Guarantees */}
              <div className="cv-import-security-grid">
                <div className="cv-security-item">
                  <ShieldCheckIcon size={22} />
                  <div>
                    <h3 className="cv-security-title">100% In-Browser Extraction</h3>
                    <p className="cv-security-desc">
                      Your files are parsed strictly in local client memory using PDF.js and Mammoth.js.
                      No resumes or personal contact details ever leave your device.
                    </p>
                  </div>
                </div>

                <div className="cv-security-item">
                  <CheckCircleIcon size={22} />
                  <div>
                    <h3 className="cv-security-title">Deterministic Data Preservation</h3>
                    <p className="cv-security-desc">
                      Dates, role titles, companies, bullet points, and degree qualifications are
                      available for review before you open the CV editor.
                    </p>
                  </div>
                </div>
              </div>

              {/* Alternative action */}
              <div className="cv-import-fallback">
                <span>Prefer to pick a design first?</span>
                <Button to="/templates" variant="secondary" size="sm">
                  Explore 10+ Art-Directed Templates
                </Button>
              </div>
            </div>
          </>
        ) : (
          /* =========================================================================
             STEP 2: REVIEW & VERIFICATION SCREEN (Preserved downstream review flow)
             ========================================================================= */
          reviewCV && (
            <div className="cv-review-container">
              <p role="status">{isExtracting ? extractingStatus : 'Changing the file list rebuilds the review from the selected originals. Make final edits after selecting all files.'}</p>
              <fieldset disabled={isExtracting} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
              {/* Header Status Bar */}
              <div className="cv-review-header-bar">
                <div className="cv-review-doc-info">
                  <FileTextIcon size={28} className="cv-selected-file__icon" />
                  <div>
                    <div className="cv-review-doc-name">
                      {uploadedDocs.length > 1
                        ? `${uploadedDocs.length} Documents Consolidated`
                        : uploadedDocs[0]?.name || (selectedFile ? selectedFile.name : `${reviewCV.personal.fullName || 'Imported'} Resume`)}
                    </div>
                    <div className="cv-review-doc-meta">
                      {uploadedDocs.length > 1
                        ? `Sources: ${uploadedDocs.map((d) => d.name).join(', ')} • `
                        : `Format: ${detectedFormat.toUpperCase()} • `}
                      {reviewCV.experience.length} Positions • {reviewCV.education.length} Education •{' '}
                      {reviewCV.certifications.length} Certifications • {reviewCV.projects.length} Projects •{' '}
                      {reviewCV.skills.length} Skills Extracted
                    </div>
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setStep('upload');
                    setReviewCV(null);
                    setUploadedDocs([]);
                    setSelectedFile(null);
                  }}
                >
                  ← Upload Different Files
                </Button>
              </div>

              {/* Extraction Engine Status Banner */}
              {extractionMode === 'gemini-ai' ? (
                <div className="cv-review-engine-banner cv-review-engine-banner--ai">
                  <SparklesIcon size={18} />
                  <span>
                    Extracted with <strong>Google Gemini 3.5 Flash-Lite</strong> — Multi-pass semantic document understanding and cross-document reconciliation applied.
                  </span>
                </div>
              ) : extractionMode === 'partial-ai' ? (
                <div className="cv-review-engine-banner cv-review-engine-banner--ai">
                  <SparklesIcon size={18} />
                  <span>
                    Hybrid Extraction — <strong>Local Engine</strong> parsed readable documents in-browser and <strong>Google Gemini 3.5 Flash-Lite</strong> completed the remaining files.
                  </span>
                </div>
              ) : (
                <div className="cv-review-engine-banner cv-review-engine-banner--fallback">
                  <ShieldCheckIcon size={18} />
                  <span>
                    {useAIExtraction ? (
                      <>
                        AI extraction unavailable — fell back to <strong>Local Deterministic Engine</strong> (parsed directly in browser memory via PDF.js, Mammoth.js, and local OCR).
                      </>
                    ) : (
                      <>
                        Extracted with <strong>Local Deterministic Engine</strong> — Parsed directly in browser memory via PDF.js, Mammoth.js, and local OCR.
                      </>
                    )}
                  </span>
                </div>
              )}

              {/* Uploaded Documents List & Management (Multiple Document Support) */}
              {uploadedDocs.length > 0 && (
                <div className="cv-review-docs-section">
                  <div className="cv-review-docs-header">
                    <span className="cv-review-docs-title">
                      Uploaded Documents ({uploadedDocs.length})
                    </span>
                    <button
                      type="button"
                      className="cv-review-add-doc-btn"
                      onClick={() => addMoreInputRef.current?.click()}
                    >
                      <PlusIcon size={14} />
                      <span>Add More Documents</span>
                    </button>
                    <input
                      ref={addMoreInputRef}
                      type="file"
                      accept=".pdf,.docx,.json,.txt,.jpg,.jpeg,.png"
                      multiple
                      style={{ display: 'none' }}
                      onChange={handleAddMoreChange}
                      aria-label="Add more documents"
                    />
                  </div>

                  <div className="cv-review-docs-list">
                    {uploadedDocs.map((doc) => (
                      <div
                        key={doc.id}
                        className={`cv-review-doc-chip ${
                          doc.status === 'error' ? 'cv-review-doc-chip--error' : ''
                        }`}
                      >
                        <FileTextIcon size={16} className="cv-doc-chip-icon" />
                        <div className="cv-doc-chip-info">
                          <span className="cv-doc-chip-name">{doc.name}</span>
                          <span className="cv-doc-chip-meta">
                            {doc.format.toUpperCase()} • {(doc.size / 1024).toFixed(1)} KB

                          </span>
                        </div>
                        {doc.status === 'success' ? (
                          <span className="cv-doc-status-badge cv-doc-status-badge--success">
                            ✓ Extracted
                          </span>
                        ) : doc.status === 'extracting' ? (
                          <span className="cv-doc-status-badge cv-doc-status-badge--loading">
                            Extracting...
                          </span>
                        ) : (
                          <span
                            className="cv-doc-status-badge cv-doc-status-badge--error"
                            title={doc.error}
                          >
                            ⚠ Notice
                          </span>
                        )}
                        <button
                          type="button"
                          className="cv-doc-chip-remove"
                          onClick={() => removeDocument(doc.id)}
                          aria-label={`Remove ${doc.name}`}
                          title={`Remove ${doc.name}`}
                        >
                          <XIcon size={14} />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Warnings Banner if any */}
              {warnings.length > 0 && (
                <div className="cv-review-warnings-box">
                  <strong>Verification Notices:</strong>
                  {warnings.map((w, i) => (
                    <div key={i}>• {w.message}</div>
                  ))}
                </div>
              )}

              {/* Template Picker */}
              <div className="cv-review-template-section">
                <h3 className="cv-review-template-title">Choose Initial Template</h3>
                <div className="cv-review-template-grid">
                  {TEMPLATES_REGISTRY.map((t) => (
                    <div
                      key={t.id}
                      className={`cv-review-tpl-card ${
                        selectedTemplateId === t.id ? 'cv-review-tpl-card--active' : ''
                      }`}
                      onClick={() => setSelectedTemplateId(t.id)}
                    >
                      <span
                        className="cv-review-tpl-dot"
                        style={{ backgroundColor: t.primaryColor }}
                      />
                      <span className="cv-review-tpl-name">{t.name}</span>
                      <span className="cv-review-tpl-cat">{t.categoryLabel}</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Editable Extracted Sections */}
              <div className="cv-review-sections">
                {/* 1. Personal Contact Details */}
                <Card variant="default" padding="lg" className="cv-review-card">
                  <h3 className="cv-review-card-title">1. Personal Information</h3>
                  <div className="cv-review-grid">
                    <div className="cv-review-field">
                      <label className="cv-review-label">Candidate Name</label>
                      <input
                        type="text"
                        value={reviewCV.personal.fullName}
                        onChange={(e) => updatePersonalInfo('fullName', e.target.value)}
                        className="cv-review-input"
                        placeholder="Candidate Name"
                      />
                    </div>
                    <div className="cv-review-field">
                      <label className="cv-review-label">Target Role / Title</label>
                      <input
                        type="text"
                        value={reviewCV.personal.targetRole}
                        onChange={(e) => updatePersonalInfo('targetRole', e.target.value)}
                        className="cv-review-input"
                        placeholder="Professional Title"
                      />
                    </div>
                    <div className="cv-review-field">
                      <label className="cv-review-label">Email Address</label>
                      <input
                        type="email"
                        value={reviewCV.personal.email}
                        onChange={(e) => updatePersonalInfo('email', e.target.value)}
                        className="cv-review-input"
                        placeholder="email@example.com"
                      />
                    </div>
                    <div className="cv-review-field">
                      <label className="cv-review-label">Phone Number</label>
                      <input
                        type="text"
                        value={reviewCV.personal.phone}
                        onChange={(e) => updatePersonalInfo('phone', e.target.value)}
                        className="cv-review-input"
                        placeholder="+1 (555) 000-0000"
                      />
                    </div>
                    <div className="cv-review-field">
                      <label className="cv-review-label">Location</label>
                      <input
                        type="text"
                        value={reviewCV.personal.location}
                        onChange={(e) => updatePersonalInfo('location', e.target.value)}
                        className="cv-review-input"
                        placeholder="City, State / Country"
                      />
                    </div>
                    <div className="cv-review-field">
                      <label className="cv-review-label">LinkedIn Profile</label>
                      <input
                        type="text"
                        value={reviewCV.personal.linkedin || ''}
                        onChange={(e) => updatePersonalInfo('linkedin', e.target.value)}
                        className="cv-review-input"
                        placeholder="linkedin.com/in/username"
                      />
                    </div>
                    <div className="cv-review-field">
                      <label className="cv-review-label">Website / Portfolio</label>
                      <input
                        type="text"
                        value={reviewCV.personal.website || ''}
                        onChange={(e) => updatePersonalInfo('website', e.target.value)}
                        className="cv-review-input"
                        placeholder="https://yourportfolio.com"
                      />
                    </div>
                  </div>
                </Card>

                {/* 2. Professional Summary */}
                <Card variant="default" padding="lg" className="cv-review-card">
                  <h3 className="cv-review-card-title">2. Professional Summary</h3>
                  <textarea
                    rows={4}
                    value={reviewCV.summary.replace(/<[^>]*>/g, '')}
                    onChange={(e) => updateSummary(e.target.value)}
                    className="cv-review-textarea"
                    placeholder="Brief career overview..."
                  />
                </Card>

                {/* 3. Work Experience */}
                <Card variant="default" padding="lg" className="cv-review-card">
                  <div className="cv-review-section-header">
                    <h3 className="cv-review-card-title">
                      3. Work Experience ({reviewCV.experience.length})
                    </h3>
                    <Button variant="outline" size="sm" onClick={addExperienceItem}>
                      + Add Position
                    </Button>
                  </div>

                  <div className="cv-review-items-stack">
                    {reviewCV.experience.map((exp) => (
                      <div key={exp.id} className="cv-review-item-box">
                        <div className="cv-review-item-top">
                          <input
                            type="text"
                            value={exp.title}
                            onChange={(e) => updateExperienceItem(exp.id, { title: e.target.value })}
                            className="cv-review-input cv-review-input--bold"
                            placeholder="Role Title"
                          />
                          <button
                            type="button"
                            className="cv-review-item-del"
                            onClick={() => removeExperienceItem(exp.id)}
                            aria-label="Delete position"
                          >
                            ✕
                          </button>
                        </div>
                        <div className="cv-review-item-row">
                          <input
                            type="text"
                            value={exp.company}
                            onChange={(e) => updateExperienceItem(exp.id, { company: e.target.value })}
                            className="cv-review-input"
                            placeholder="Company Name"
                          />
                          <div className="cv-review-dates-row">
                            <input
                              type="text"
                              value={exp.startDate}
                              onChange={(e) => updateExperienceItem(exp.id, { startDate: e.target.value })}
                              className="cv-review-input cv-review-input--short"
                              placeholder="Start Date"
                            />
                            <span>—</span>
                            <input
                              type="text"
                              value={exp.endDate}
                              onChange={(e) => updateExperienceItem(exp.id, { endDate: e.target.value })}
                              className="cv-review-input cv-review-input--short"
                              placeholder="End Date"
                            />
                          </div>
                        </div>

                        {/* Bullets List */}
                        <div className="cv-review-bullets">
                          <label className="cv-review-sublabel">Responsibilities &amp; Achievements</label>
                          {exp.bullets.map((b, bIdx) => (
                            <div key={bIdx} className="cv-review-bullet-row">
                              <span>•</span>
                              <input
                                type="text"
                                value={b}
                                onChange={(e) => {
                                  const updatedBullets = [...exp.bullets];
                                  updatedBullets[bIdx] = e.target.value;
                                  updateExperienceItem(exp.id, { bullets: updatedBullets });
                                }}
                                className="cv-review-input cv-review-input--bullet"
                              />
                              <button
                                type="button"
                                className="cv-review-bullet-del"
                                onClick={() => {
                                  const updatedBullets = exp.bullets.filter((_, i) => i !== bIdx);
                                  updateExperienceItem(exp.id, { bullets: updatedBullets });
                                }}
                              >
                                ✕
                              </button>
                            </div>
                          ))}
                          <button
                            type="button"
                            className="cv-review-add-bullet-btn"
                            onClick={() => {
                              updateExperienceItem(exp.id, {
                                bullets: [...exp.bullets, 'New responsibility or achievement'],
                              });
                            }}
                          >
                            + Add Bullet Point
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </Card>

                {/* 4. Education */}
                <Card variant="default" padding="lg" className="cv-review-card">
                  <div className="cv-review-section-header">
                    <h3 className="cv-review-card-title">
                      4. Education ({reviewCV.education.length})
                    </h3>
                    <Button variant="outline" size="sm" onClick={addEducationItem}>
                      + Add Education
                    </Button>
                  </div>

                  <div className="cv-review-items-stack">
                    {reviewCV.education.map((edu) => (
                      <div key={edu.id} className="cv-review-item-box">
                        <div className="cv-review-item-top">
                          <input
                            type="text"
                            value={edu.degree}
                            onChange={(e) => updateEducationItem(edu.id, { degree: e.target.value })}
                            className="cv-review-input cv-review-input--bold"
                            placeholder="Degree / Major"
                          />
                          <button
                            type="button"
                            className="cv-review-item-del"
                            onClick={() => removeEducationItem(edu.id)}
                            aria-label="Delete education"
                          >
                            ✕
                          </button>
                        </div>
                        <div className="cv-review-item-row">
                          <input
                            type="text"
                            value={edu.school}
                            onChange={(e) => updateEducationItem(edu.id, { school: e.target.value })}
                            className="cv-review-input"
                            placeholder="University / Institution"
                          />
                          <input
                            type="text"
                            value={edu.endDate}
                            onChange={(e) => updateEducationItem(edu.id, { endDate: e.target.value })}
                            className="cv-review-input cv-review-input--short"
                            placeholder="Year"
                          />
                        </div>
                        <div className="cv-review-item-row">
                          <input
                            type="text"
                            value={edu.honors || ''}
                            onChange={(e) => updateEducationItem(edu.id, { honors: e.target.value })}
                            className="cv-review-input"
                            placeholder="Percentage / CGPA / Honors (optional)"
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </Card>

                {/* 5. Core Skills */}
                <Card variant="default" padding="lg" className="cv-review-card">
                  <h3 className="cv-review-card-title">
                    5. Core Competencies &amp; Skills ({reviewCV.skills.length})
                  </h3>
                  <div className="cv-review-skills-tags">
                    {reviewCV.skills.map((s) => (
                      <span key={s} className="cv-review-skill-pill">
                        {s}
                        <button
                          type="button"
                          onClick={() => removeSkill(s)}
                          aria-label={`Remove skill ${s}`}
                        >
                          ✕
                        </button>
                      </span>
                    ))}
                  </div>
                  <div className="cv-review-add-skill-row">
                    <input
                      type="text"
                      placeholder="Add another skill (e.g. Next.js, Kubernetes)..."
                      value={newSkillInput}
                      onChange={(e) => setNewSkillInput(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && addSkill()}
                      className="cv-review-input"
                    />
                    <Button variant="secondary" size="sm" onClick={addSkill}>
                      Add Skill
                    </Button>
                  </div>
                </Card>

                {/* 6. Projects */}
                <Card variant="default" padding="lg" className="cv-review-card">
                  <div className="cv-review-section-header">
                    <h3 className="cv-review-card-title">
                      6. Projects ({reviewCV.projects.length})
                    </h3>
                    <Button variant="outline" size="sm" onClick={addProjectItem}>
                      + Add Project
                    </Button>
                  </div>

                  <div className="cv-review-items-stack">
                    {reviewCV.projects.map((proj) => (
                      <div key={proj.id} className="cv-review-item-box">
                        <div className="cv-review-item-top">
                          <input
                            type="text"
                            value={proj.title}
                            onChange={(e) => updateProjectItem(proj.id, { title: e.target.value })}
                            className="cv-review-input cv-review-input--bold"
                            placeholder="Project Title"
                          />
                          <button
                            type="button"
                            className="cv-review-item-del"
                            onClick={() => removeProjectItem(proj.id)}
                            aria-label="Delete project"
                          >
                            ✕
                          </button>
                        </div>
                        <div className="cv-review-item-row">
                          <input
                            type="text"
                            value={proj.subtitle || ''}
                            onChange={(e) => updateProjectItem(proj.id, { subtitle: e.target.value })}
                            className="cv-review-input"
                            placeholder="Tech Stack / Subtitle"
                          />
                          <input
                            type="text"
                            value={proj.link || ''}
                            onChange={(e) => updateProjectItem(proj.id, { link: e.target.value })}
                            className="cv-review-input"
                            placeholder="Project Link (optional)"
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </Card>

                {/* 7. Certifications */}
                <Card variant="default" padding="lg" className="cv-review-card">
                  <div className="cv-review-section-header">
                    <h3 className="cv-review-card-title">
                      7. Certifications ({reviewCV.certifications.length})
                    </h3>
                    <Button variant="outline" size="sm" onClick={addCertificationItem}>
                      + Add Certification
                    </Button>
                  </div>

                  <div className="cv-review-items-stack">
                    {reviewCV.certifications.map((cert) => (
                      <div key={cert.id} className="cv-review-item-box">
                        <div className="cv-review-item-top">
                          <input
                            type="text"
                            value={cert.name}
                            onChange={(e) => updateCertificationItem(cert.id, { name: e.target.value })}
                            className="cv-review-input cv-review-input--bold"
                            placeholder="Certification Name"
                          />
                          <button
                            type="button"
                            className="cv-review-item-del"
                            onClick={() => removeCertificationItem(cert.id)}
                            aria-label="Delete certification"
                          >
                            ✕
                          </button>
                        </div>
                        <div className="cv-review-item-row">
                          <input
                            type="text"
                            value={cert.issuer}
                            onChange={(e) => updateCertificationItem(cert.id, { issuer: e.target.value })}
                            className="cv-review-input"
                            placeholder="Issuing Organization"
                          />
                          <input
                            type="text"
                            value={cert.date || ''}
                            onChange={(e) => updateCertificationItem(cert.id, { date: e.target.value })}
                            className="cv-review-input cv-review-input--short"
                            placeholder="Year / Date"
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </Card>
              </div>

              {/* Review Bottom Sticky Actions Bar */}
              <div className="cv-review-bottom-actions">
                <Button
                  variant="secondary"
                  size="lg"
                  onClick={() => {
                    setStep('upload');
                    setReviewCV(null);
                    setUploadedDocs([]);
                    setSelectedFile(null);
                  }}
                >
                  Discard &amp; Start Over
                </Button>
                <Button
                  variant="primary"
                  size="lg"
                  rightIcon={<ArrowRightIcon size={18} />}
                  onClick={handleApplyAndOpenEditor}
                >
                  Apply &amp; Open in CV Editor
                </Button>
              </div>
              </fieldset>
            </div>
          )
        )}
      </div>
    </div>
  );
};
