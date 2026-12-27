use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;

use crate::types::{BBox, CleanMode, FigureRenderMode, RenderMode};

static SUB_QUESTION_LABEL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[（(]?\s*\d+\s*[)）]|[①②③④⑤⑥⑦⑧⑨⑩]").unwrap());

static PARENT_QUESTION_HEAD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:\d{1,3}\s*[.、．]|第[一二三四五六七八九十百\d]+题|例\s*\d+|【?\s*(?:变式|训练|考点|典例|真题|练习)|[一二三四五六七八九十]+[、.．]\s)").unwrap()
});

static CONTINUATION_HEAD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^(?:已知\s*[：:]?|回答下列问题|请回答|试回答|据此回答|[（(]\s*\d+\s*[)）]|[①②③④⑤⑥⑦⑧⑨⑩])",
    )
    .unwrap()
});

static PREV_LEAD_IN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:如下|如下图所示|回答下列问题|合成路线|流程如下|反应如下|转化关系如下|已知)\s*[：:。.]?\s*$").unwrap()
});

static PREV_ENDS_WITH_FIG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{FIG_\d+\}\}\s*[。：:]?\s*$").unwrap());

static SUMMARY_BOX_LABEL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[【\[\s]*(?:感悟进阶|规律方法|思维方法|知识梳理|方法点拨|解题模板|判断途径|名师点睛|易错警示|易错点拨|考点突破|核心素养|知识拓展|规律总结|注意|温馨提示|方法总结)[】\]\s：:]*$").unwrap()
});

static CHOICE_OPTION_FRAGMENT_LABEL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^\(?[A-D]\)?[.)、．:]?$").unwrap());

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct DraftFigure {
    pub id: String,
    pub bbox: BBox,
    pub clean_mode: CleanMode,
    pub blob_key: Option<String>,
    pub smiles: Option<String>,
    pub render_mode: Option<FigureRenderMode>,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct DraftQuestion {
    pub temp_id: String,
    pub label: Option<String>,
    pub question_bbox: BBox,
    pub render_mode: RenderMode,
    pub crop_clean_mode: Option<CleanMode>,
    pub subject: String,
    pub tags: Vec<String>,
    pub markdown_content: String,
    pub figures: Vec<DraftFigure>,
    pub answer_space_mm: f64,
    pub is_marked: bool,
    pub mark_reason: Option<String>,
    pub selected: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct LayoutQuestionBox {
    pub id: Option<String>,
    pub label: Option<String>,
    pub bbox: BBox,
    pub figure_bboxes: Vec<BBox>,
    pub is_marked: bool,
    pub mark_reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct XyCutOptions {
    pub row_bucket_tolerance_y: i32,
    pub column_overlap_tolerance_x: i32,
}

impl Default for XyCutOptions {
    fn default() -> Self {
        Self {
            row_bucket_tolerance_y: 18,
            column_overlap_tolerance_x: 12,
        }
    }
}

pub struct MergeSelectedQuestionsResult {
    pub next_questions: Vec<DraftQuestion>,
    pub merged_question: DraftQuestion,
    pub removed_temp_ids: Vec<String>,
}

fn union_bbox(a: BBox, b: BBox) -> BBox {
    let na = a.sanitized();
    let nb = b.sanitized();
    BBox {
        ymin: na.ymin.min(nb.ymin),
        xmin: na.xmin.min(nb.xmin),
        ymax: na.ymax.max(nb.ymax),
        xmax: na.xmax.max(nb.xmax),
    }
    .sanitized()
}

fn box_iou_and_containment(a: BBox, b: BBox) -> (f64, f64, f64, f64) {
    let y1 = a.ymin.max(b.ymin);
    let x1 = a.xmin.max(b.xmin);
    let y2 = a.ymax.min(b.ymax);
    let x2 = a.xmax.min(b.xmax);
    let inter_w = (x2 - x1).max(0) as f64;
    let inter_h = (y2 - y1).max(0) as f64;
    let inter = inter_w * inter_h;
    let area_a = (a.width() * a.height()).max(1) as f64;
    let area_b = (b.width() * b.height()).max(1) as f64;
    let min_area = area_a.min(area_b);
    let iou = if inter > 0.0 {
        inter / (area_a + area_b - inter)
    } else {
        0.0
    };
    let containment = if inter > 0.0 { inter / min_area } else { 0.0 };
    let min_w = a.width().min(b.width()).max(1) as f64;
    let min_h = a.height().min(b.height()).max(1) as f64;
    (iou, containment, inter_w / min_w, inter_h / min_h)
}

fn are_figures_duplicate(a: BBox, b: BBox) -> bool {
    let (iou, containment, _, _) = box_iou_and_containment(a.sanitized(), b.sanitized());
    iou >= 0.55 || containment >= 0.85
}

fn merge_figure_bboxes(a: &[BBox], b: &[BBox]) -> Vec<BBox> {
    let mut merged = a.to_vec();
    for &cand in b {
        let dup = merged.iter().any(|&ex| are_figures_duplicate(ex, cand));
        if !dup {
            merged.push(cand);
        }
    }
    merged
}

fn dedupe_tags(lists: &[&[String]]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for list in lists {
        for raw in *list {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                out.push(trimmed.to_string());
            }
        }
    }
    out
}

fn pick_preferred_subject(candidates: &[&str]) -> String {
    for raw in candidates {
        let t = raw.trim();
        if !t.is_empty() && t != "未分类" {
            return t.to_string();
        }
    }
    candidates
        .iter()
        .map(|s| s.trim())
        .find(|s| !s.is_empty())
        .unwrap_or("未分类")
        .to_string()
}

fn pick_preferred_label(labels: &[Option<&str>]) -> Option<String> {
    for raw in labels.iter().flatten() {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && !SUB_QUESTION_LABEL_RE.is_match(trimmed) {
            return Some(trimmed.to_string());
        }
    }
    for raw in labels.iter().flatten() {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    None
}

/// Faithful 1:1 port of `mergeSelectedQuestionsOnPagePure`.
pub fn merge_selected_questions_on_page(
    questions: &[DraftQuestion],
    selected_temp_ids: &[String],
) -> Option<MergeSelectedQuestionsResult> {
    let target_set: Option<HashSet<&str>> = if selected_temp_ids.is_empty() {
        None
    } else {
        Some(selected_temp_ids.iter().map(String::as_str).collect())
    };

    let target_indices: Vec<usize> = questions
        .iter()
        .enumerate()
        .filter(|(_, q)| match &target_set {
            Some(set) => set.contains(q.temp_id.as_str()),
            None => q.selected,
        })
        .map(|(idx, _)| idx)
        .collect();

    if target_indices.len() < 2 {
        return None;
    }

    let targets: Vec<&DraftQuestion> = target_indices.iter().map(|&i| &questions[i]).collect();
    let mut merged_bbox = targets[0].question_bbox.sanitized();
    for t in &targets[1..] {
        merged_bbox = union_bbox(merged_bbox, t.question_bbox);
    }

    let mut merged_figures: Vec<DraftFigure> = Vec::new();
    for q in &targets {
        for fig in &q.figures {
            if let Some(dup_idx) = merged_figures
                .iter()
                .position(|kept| are_figures_duplicate(kept.bbox, fig.bbox))
            {
                if merged_figures[dup_idx].blob_key.is_none() && fig.blob_key.is_some() {
                    merged_figures[dup_idx].blob_key = fig.blob_key.clone();
                }
                continue;
            }
            let mut copy = fig.clone();
            copy.bbox = fig.bbox.sanitized();
            merged_figures.push(copy);
        }
    }
    for (idx, fig) in merged_figures.iter_mut().enumerate() {
        fig.id = format!("FIG_{idx}");
    }

    let labels: Vec<Option<&str>> = targets.iter().map(|q| q.label.as_deref()).collect();
    let subjects: Vec<&str> = targets.iter().map(|q| q.subject.as_str()).collect();
    let tag_slices: Vec<&[String]> = targets.iter().map(|q| q.tags.as_slice()).collect();
    let first_mark_reason = targets
        .iter()
        .find_map(|q| {
            q.mark_reason
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(str::to_string);

    let merged_question = DraftQuestion {
        temp_id: format!(
            "merged_{}",
            &uuid::Uuid::new_v4().simple().to_string()[..12]
        ),
        label: pick_preferred_label(&labels),
        question_bbox: merged_bbox,
        render_mode: RenderMode::Hybrid,
        crop_clean_mode: targets[0].crop_clean_mode,
        subject: pick_preferred_subject(&subjects),
        tags: dedupe_tags(&tag_slices),
        markdown_content: String::new(),
        figures: merged_figures,
        answer_space_mm: if targets[0].answer_space_mm > 0.0 {
            targets[0].answer_space_mm
        } else {
            35.0
        },
        is_marked: targets.iter().any(|q| q.is_marked),
        mark_reason: first_mark_reason,
        selected: true,
    };

    let first_idx = target_indices[0];
    let remove_set: HashSet<usize> = target_indices[1..].iter().copied().collect();
    let mut next_questions = Vec::with_capacity(questions.len() - remove_set.len());
    for (idx, q) in questions.iter().enumerate() {
        if idx == first_idx {
            next_questions.push(merged_question.clone());
        } else if !remove_set.contains(&idx) {
            next_questions.push(q.clone());
        }
    }

    let removed_temp_ids = targets.iter().map(|q| q.temp_id.clone()).collect();
    Some(MergeSelectedQuestionsResult {
        next_questions,
        merged_question,
        removed_temp_ids,
    })
}

/// Replaces `{{OLD_ID}}` tokens using two-phase unique sentinels to prevent chain overwrites.
fn replace_figure_placeholders_two_phase(
    markdown: &str,
    remap_entries: &[(String, String, String)],
) -> String {
    let mut text = markdown.to_string();
    // Phase 1: replace all old placeholders with unique sentinels
    for (old_id, sentinel, _) in remap_entries {
        let escaped = regex::escape(old_id);
        if let Ok(re) = Regex::new(&format!(r"\{{\{{\s*{escaped}\s*\}}\}}")) {
            text = re.replace_all(&text, sentinel.as_str()).into_owned();
        }
    }
    // Phase 2: replace sentinels with final non-colliding IDs
    for (_, sentinel, new_id) in remap_entries {
        text = text.replace(sentinel.as_str(), &format!("{{{{{new_id}}}}}"));
    }
    text
}

/// Faithful 1:1 port of `mergeAdjacentQuestions` with two-phase sentinel figure remapping.
pub fn merge_adjacent_draft_questions(
    prev: &DraftQuestion,
    next: &DraftQuestion,
    is_cross_page: bool,
) -> DraftQuestion {
    let mut used_ids: HashSet<String> = HashSet::new();
    let mut prev_figures: Vec<DraftFigure> = Vec::with_capacity(prev.figures.len());
    for (idx, fig) in prev.figures.iter().enumerate() {
        let mut id = fig.id.trim().to_string();
        if id.is_empty() {
            id = format!("FIG_{idx}");
        }
        if used_ids.contains(&id) {
            let mut suffix = idx;
            while used_ids.contains(&format!("FIG_{suffix}")) {
                suffix += 1;
            }
            id = format!("FIG_{suffix}");
        }
        used_ids.insert(id.clone());
        let mut copy = fig.clone();
        copy.id = id;
        prev_figures.push(copy);
    }

    let mut remap_entries: Vec<(String, String, String)> = Vec::new();
    let mut next_idx_counter = prev_figures.len();
    let stamp = uuid::Uuid::new_v4().simple().to_string();
    let mut remapped_next_figures: Vec<DraftFigure> = Vec::with_capacity(next.figures.len());

    for (i, fig) in next.figures.iter().enumerate() {
        let old_id = fig.id.trim().to_string();
        let mut new_id = format!("FIG_{next_idx_counter}");
        while used_ids.contains(&new_id) {
            next_idx_counter += 1;
            new_id = format!("FIG_{next_idx_counter}");
        }
        used_ids.insert(new_id.clone());
        next_idx_counter += 1;

        if !old_id.is_empty() {
            remap_entries.push((
                old_id,
                format!("__MB_FIG_REMAP_{i}_{}__", &stamp[..8]),
                new_id.clone(),
            ));
        }

        let mut copy = fig.clone();
        copy.id = new_id;
        remapped_next_figures.push(copy);
    }

    let next_md_trimmed = next.markdown_content.trim();
    let remapped_next_md = if !next_md_trimmed.is_empty() && !remap_entries.is_empty() {
        replace_figure_placeholders_two_phase(next_md_trimmed, &remap_entries)
    } else {
        next_md_trimmed.to_string()
    };

    let prev_md = prev.markdown_content.trim();
    let merged_md = if !prev_md.is_empty() && !remapped_next_md.is_empty() {
        format!("{prev_md}\n\n{remapped_next_md}")
    } else if !prev_md.is_empty() {
        prev_md.to_string()
    } else {
        remapped_next_md
    };

    let merged_bbox = if is_cross_page {
        prev.question_bbox
    } else {
        union_bbox(prev.question_bbox, next.question_bbox)
    };
    let next_render_mode = if !merged_md.trim().is_empty() {
        RenderMode::Hybrid
    } else {
        prev.render_mode
    };
    let preferred_label = pick_preferred_label(&[prev.label.as_deref(), next.label.as_deref()]);
    let subject = pick_preferred_subject(&[prev.subject.as_str(), next.subject.as_str()]);
    let tags = dedupe_tags(&[prev.tags.as_slice(), next.tags.as_slice()]);
    prev_figures.extend(remapped_next_figures);

    DraftQuestion {
        temp_id: prev.temp_id.clone(),
        label: preferred_label,
        question_bbox: merged_bbox,
        render_mode: next_render_mode,
        crop_clean_mode: prev.crop_clean_mode.or(next.crop_clean_mode),
        subject,
        tags,
        markdown_content: merged_md,
        figures: prev_figures,
        answer_space_mm: prev.answer_space_mm,
        is_marked: prev.is_marked || next.is_marked,
        mark_reason: prev
            .mark_reason
            .clone()
            .or_else(|| next.mark_reason.clone()),
        selected: prev.selected || next.selected,
    }
}

/// Faithful 1:1 port of `detectCrossPageContinuation`.
pub fn detect_cross_page_continuation_heuristic(
    prev: &DraftQuestion,
    next: &DraftQuestion,
) -> bool {
    let prev_md = prev.markdown_content.trim();
    let has_prev_signal = !prev.figures.is_empty()
        || PREV_LEAD_IN_RE.is_match(prev_md)
        || PREV_ENDS_WITH_FIG_RE.is_match(prev_md);
    if !has_prev_signal {
        return false;
    }

    if let Some(label) = next.label.as_deref().map(str::trim)
        && !label.is_empty()
        && PARENT_QUESTION_HEAD_RE.is_match(label)
    {
        return false;
    }

    let next_first_line = next
        .markdown_content
        .lines()
        .map(|l| l.trim_start_matches(['#', '>', '*', ' ', '\t']).trim())
        .find(|l| !l.is_empty());
    let Some(first_line) = next_first_line else {
        return false;
    };

    if PARENT_QUESTION_HEAD_RE.is_match(first_line) {
        return false;
    }
    CONTINUATION_HEAD_RE.is_match(first_line)
}

fn is_pure_diagram_box(item: &LayoutQuestionBox) -> bool {
    let has_no_parent_label = item
        .label
        .as_deref()
        .map(str::trim)
        .map(|l| l.is_empty())
        .unwrap_or(true);
    if !has_no_parent_label || item.figure_bboxes.is_empty() {
        return false;
    }
    let q_area = (item.bbox.width() * item.bbox.height()).max(1) as f64;
    let max_fig_area = item
        .figure_bboxes
        .iter()
        .map(|fb| (fb.width() * fb.height()).max(0) as f64)
        .fold(0.0f64, f64::max);
    max_fig_area / q_area >= 0.55
}

fn dedupe_overlapping_layout_boxes(list: &[LayoutQuestionBox]) -> Vec<LayoutQuestionBox> {
    let mut working: Vec<LayoutQuestionBox> = list.to_vec();
    let mut changed = true;

    while changed {
        changed = false;
        working.sort_by_key(|item| (item.bbox.ymin, item.bbox.xmin));
        let mut next: Vec<LayoutQuestionBox> = Vec::with_capacity(working.len());

        for item in working {
            let mut merged_idx: Option<usize> = None;
            for (i, existing) in next.iter().enumerate() {
                let (iou, containment, horiz_overlap, vert_overlap) =
                    box_iou_and_containment(existing.bbox, item.bbox);
                let high_overlap = iou >= 0.60 || containment >= 0.82;
                let same_col_fragment = horiz_overlap >= 0.65 && vert_overlap >= 0.22;
                if high_overlap || same_col_fragment {
                    merged_idx = Some(i);
                    break;
                }
            }
            if let Some(i) = merged_idx {
                let target = &mut next[i];
                target.id = target.id.clone().or_else(|| item.id.clone());
                target.label =
                    pick_preferred_label(&[target.label.as_deref(), item.label.as_deref()]);
                target.bbox = union_bbox(target.bbox, item.bbox);
                target.figure_bboxes =
                    merge_figure_bboxes(&target.figure_bboxes, &item.figure_bboxes);
                target.is_marked = target.is_marked || item.is_marked;
                target.mark_reason = target
                    .mark_reason
                    .clone()
                    .or_else(|| item.mark_reason.clone());
                changed = true;
            } else {
                next.push(item);
            }
        }
        working = next;
    }

    working
}

/// Faithful port of `postProcessLayoutQuestions` including:
/// 1) Summary box label filter
/// 2) Fixed-point overlap/nested deduplication
/// 3) Choice option fragment anti-split fusion (`A.`, `B.`, `C.`, `D.`)
/// 4) Pure-diagram + following subquestion (`(1)`, `①`) fusion
/// 5) Tiny unlabeled single-line stub filter
pub fn post_process_layout_boxes(raw_items: &[LayoutQuestionBox]) -> Vec<LayoutQuestionBox> {
    if raw_items.is_empty() {
        return Vec::new();
    }

    let filtered: Vec<LayoutQuestionBox> = raw_items
        .iter()
        .filter(|item| match item.label.as_deref().map(str::trim) {
            Some(l) if !l.is_empty() => !SUMMARY_BOX_LABEL_RE.is_match(l),
            _ => true,
        })
        .cloned()
        .collect();

    let deduped = dedupe_overlapping_layout_boxes(&filtered);

    // Fuse pure-diagram blocks with an immediately following subquestion block in the same column
    let mut fused_diagrams: Vec<LayoutQuestionBox> = Vec::with_capacity(deduped.len());
    let mut idx = 0usize;
    while idx < deduped.len() {
        let cur = &deduped[idx];
        if is_pure_diagram_box(cur) && idx + 1 < deduped.len() {
            let nxt = &deduped[idx + 1];
            let nxt_is_sub = nxt
                .label
                .as_deref()
                .map(str::trim)
                .map(|l| !l.is_empty() && SUB_QUESTION_LABEL_RE.is_match(l))
                .unwrap_or(false);
            let gap_y = nxt.bbox.ymin - cur.bbox.ymax;
            let (_, _, horiz_overlap, _) = box_iou_and_containment(cur.bbox, nxt.bbox);
            if nxt_is_sub && (-24..=55).contains(&gap_y) && horiz_overlap >= 0.45 {
                let mut merged = cur.clone();
                merged.id = cur.id.clone().or_else(|| nxt.id.clone());
                merged.label = nxt.label.clone();
                merged.bbox = union_bbox(cur.bbox, nxt.bbox);
                merged.figure_bboxes = merge_figure_bboxes(&cur.figure_bboxes, &nxt.figure_bboxes);
                merged.is_marked = cur.is_marked || nxt.is_marked;
                merged.mark_reason = cur.mark_reason.clone().or_else(|| nxt.mark_reason.clone());
                fused_diagrams.push(merged);
                idx += 2;
                continue;
            }
        }
        fused_diagrams.push(cur.clone());
        idx += 1;
    }

    // Choice option anti-split & thin fragment attachment
    let mut merged_fragments: Vec<LayoutQuestionBox> = Vec::new();
    for item in fused_diagrams {
        let label = item.label.as_deref().map(str::trim).unwrap_or("");
        let h = item.bbox.height();
        let w = item.bbox.width();
        let is_choice_fragment =
            !label.is_empty() && CHOICE_OPTION_FRAGMENT_LABEL_RE.is_match(label);
        let is_unlabeled_thin = label.is_empty() && h <= 68 && w >= 80;

        if (is_choice_fragment || is_unlabeled_thin) && !merged_fragments.is_empty() {
            let mut best_prev_idx: Option<usize> = None;
            let mut best_gap = i32::MAX;
            for i in (0..merged_fragments.len()).rev() {
                let prev = &merged_fragments[i];
                if prev.bbox.height() > 520 {
                    continue;
                }
                let gap_y = item.bbox.ymin - prev.bbox.ymax;
                if !(-24..=45).contains(&gap_y) {
                    continue;
                }
                let (_, _, horiz_overlap, _) = box_iou_and_containment(prev.bbox, item.bbox);
                if horiz_overlap >= 0.50 && gap_y < best_gap {
                    best_gap = gap_y;
                    best_prev_idx = Some(i);
                }
            }
            if let Some(prev_idx) = best_prev_idx {
                let prev = &mut merged_fragments[prev_idx];
                prev.bbox = union_bbox(prev.bbox, item.bbox);
                prev.figure_bboxes = merge_figure_bboxes(&prev.figure_bboxes, &item.figure_bboxes);
                prev.is_marked = prev.is_marked || item.is_marked;
                prev.mark_reason = prev
                    .mark_reason
                    .clone()
                    .or_else(|| item.mark_reason.clone());
                continue;
            }
        }

        if label.is_empty() && item.figure_bboxes.is_empty() && h < 24 && w > 120 {
            continue;
        }
        merged_fragments.push(item);
    }

    dedupe_overlapping_layout_boxes(&merged_fragments)
}

#[derive(Clone)]
struct IndexedBox {
    item: LayoutQuestionBox,
    bbox: BBox,
    orig_idx: usize,
}

fn compare_reading_fallback(a: &IndexedBox, b: &IndexedBox) -> std::cmp::Ordering {
    (
        a.bbox.ymin,
        a.bbox.xmin,
        a.bbox.ymax,
        a.bbox.xmax,
        a.orig_idx,
    )
        .cmp(&(
            b.bbox.ymin,
            b.bbox.xmin,
            b.bbox.ymax,
            b.bbox.xmax,
            b.orig_idx,
        ))
}

fn try_split_columns_x(nodes: &[IndexedBox], overlap_tol_x: i32) -> Option<Vec<Vec<IndexedBox>>> {
    if nodes.len() < 2 {
        return None;
    }
    let mut by_x = nodes.to_vec();
    by_x.sort_by(|a, b| {
        a.bbox
            .xmin
            .cmp(&b.bbox.xmin)
            .then_with(|| compare_reading_fallback(a, b))
    });

    let mut groups: Vec<Vec<IndexedBox>> = Vec::new();
    let mut current = vec![by_x[0].clone()];
    let mut current_min_x = by_x[0].bbox.xmin;
    let mut current_max_x = by_x[0].bbox.xmax;

    for node in by_x.into_iter().skip(1) {
        let overlap = current_max_x - node.bbox.xmin;
        let current_w = (current_max_x - current_min_x).max(1);
        let node_w = node.bbox.width().max(1);
        let min_w = current_w.min(node_w) as f64;
        let is_clean_gap =
            overlap <= 0 || (overlap <= overlap_tol_x && (overlap as f64 / min_w) < 0.12);
        if is_clean_gap {
            groups.push(current);
            current_min_x = node.bbox.xmin;
            current_max_x = node.bbox.xmax;
            current = vec![node];
        } else {
            current_max_x = current_max_x.max(node.bbox.xmax);
            current.push(node);
        }
    }
    groups.push(current);
    if groups.len() > 1 { Some(groups) } else { None }
}

fn try_split_bands_y(nodes: &[IndexedBox]) -> Option<Vec<Vec<IndexedBox>>> {
    if nodes.len() < 2 {
        return None;
    }
    let mut by_y = nodes.to_vec();
    by_y.sort_by(|a, b| {
        a.bbox
            .ymin
            .cmp(&b.bbox.ymin)
            .then_with(|| compare_reading_fallback(a, b))
    });

    let mut bands: Vec<Vec<IndexedBox>> = Vec::new();
    let mut current = vec![by_y[0].clone()];
    let mut current_min_y = by_y[0].bbox.ymin;
    let mut current_max_y = by_y[0].bbox.ymax;

    for node in by_y.into_iter().skip(1) {
        let overlap = current_max_y - node.bbox.ymin;
        let current_h = (current_max_y - current_min_y).max(1);
        let node_h = node.bbox.height().max(1);
        let min_h = current_h.min(node_h) as f64;
        let is_clean_gap = overlap <= 0 || (overlap <= 10 && (overlap as f64 / min_h) < 0.12);
        if is_clean_gap {
            bands.push(current);
            current_min_y = node.bbox.ymin;
            current_max_y = node.bbox.ymax;
            current = vec![node];
        } else {
            current_max_y = current_max_y.max(node.bbox.ymax);
            current.push(node);
        }
    }
    bands.push(current);
    if bands.len() > 1 { Some(bands) } else { None }
}

fn sort_row_bucketed(nodes: &[IndexedBox], row_tol_y: i32) -> Vec<IndexedBox> {
    if nodes.len() <= 1 {
        return nodes.to_vec();
    }
    let mut sorted_by_y = nodes.to_vec();
    sorted_by_y.sort_by(compare_reading_fallback);
    let mut buckets: Vec<Vec<IndexedBox>> = Vec::new();

    for node in sorted_by_y {
        if let Some(last_bucket) = buckets.last_mut() {
            let anchor = &last_bucket[0];
            let dy = (node.bbox.ymin - anchor.bbox.ymin).abs();
            let v_overlap =
                anchor.bbox.ymax.min(node.bbox.ymax) - anchor.bbox.ymin.max(node.bbox.ymin);
            if dy <= row_tol_y && v_overlap > 0 {
                last_bucket.push(node);
                continue;
            }
        }
        buckets.push(vec![node]);
    }

    let mut out = Vec::with_capacity(nodes.len());
    for mut bucket in buckets {
        bucket.sort_by(|a, b| {
            a.bbox
                .xmin
                .cmp(&b.bbox.xmin)
                .then_with(|| compare_reading_fallback(a, b))
        });
        out.extend(bucket);
    }
    out
}

fn xy_cut_recursive(
    nodes: &[IndexedBox],
    row_tol_y: i32,
    overlap_tol_x: i32,
    depth: usize,
) -> Vec<IndexedBox> {
    if nodes.len() <= 1 || depth > 24 {
        return sort_row_bucketed(nodes, row_tol_y);
    }
    if let Some(col_groups) = try_split_columns_x(nodes, overlap_tol_x) {
        let mut out = Vec::with_capacity(nodes.len());
        for group in col_groups {
            out.extend(xy_cut_recursive(
                &group,
                row_tol_y,
                overlap_tol_x,
                depth + 1,
            ));
        }
        return out;
    }
    if let Some(y_bands) = try_split_bands_y(nodes) {
        let mut out = Vec::with_capacity(nodes.len());
        for band in y_bands {
            out.extend(xy_cut_recursive(&band, row_tol_y, overlap_tol_x, depth + 1));
        }
        return out;
    }
    sort_row_bucketed(nodes, row_tol_y)
}

/// Faithful 1:1 port of `sortQuestionsByXYCut` from `src/utils/questionBoxRefiner.ts`.
pub fn sort_layout_boxes_by_xy_cut(
    items: &[LayoutQuestionBox],
    options: &XyCutOptions,
) -> Vec<LayoutQuestionBox> {
    if items.len() <= 1 {
        return items.to_vec();
    }
    let indexed: Vec<IndexedBox> = items
        .iter()
        .enumerate()
        .map(|(orig_idx, item)| IndexedBox {
            item: item.clone(),
            bbox: item.bbox.sanitized(),
            orig_idx,
        })
        .collect();
    xy_cut_recursive(
        &indexed,
        options.row_bucket_tolerance_y,
        options.column_overlap_tolerance_x,
        0,
    )
    .into_iter()
    .map(|n| n.item)
    .collect()
}
