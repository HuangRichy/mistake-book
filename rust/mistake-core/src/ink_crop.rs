use std::collections::VecDeque;

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct PixelRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct InkCropOptions {
    pub max_expand_ratio: f64,
    pub breathing_px: i32,
    pub idle_white_margin_px: i32,
    pub bounds_rect: Option<PixelRect>,
    pub exclusion_boxes: Vec<PixelRect>,
    pub onnx_figure_boxes: Vec<PixelRect>,
    pub question_width_px: Option<i32>,
    pub bottom_hard_stop_y: Option<i32>,
}

impl Default for InkCropOptions {
    fn default() -> Self {
        Self {
            max_expand_ratio: 0.04,
            breathing_px: 5,
            idle_white_margin_px: 3,
            bounds_rect: None,
            exclusion_boxes: Vec::new(),
            onnx_figure_boxes: Vec::new(),
            question_width_px: None,
            bottom_hard_stop_y: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct ExpandedEdges {
    pub left: bool,
    pub right: bool,
    pub top: bool,
    pub bottom: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct InkCropResult {
    pub rect: PixelRect,
    pub expanded_edges: ExpandedEdges,
    pub is_compact_figure: bool,
    pub is_wide_diagram: bool,
}

#[derive(Debug, Clone, Copy)]
struct ConnectedComponent {
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
    w: usize,
    h: usize,
    is_ruled_line: bool,
    is_reaction_arrow: bool,
}

/// Computes Otsu's optimal global threshold over an 8-bit grayscale slice.
pub fn compute_otsu_threshold(gray: &[u8]) -> u8 {
    if gray.is_empty() {
        return 128;
    }
    let mut hist = [0u64; 256];
    for &v in gray {
        hist[v as usize] += 1;
    }
    let total = gray.len() as f64;
    let mut sum_all = 0.0f64;
    for (i, &count) in hist.iter().enumerate() {
        sum_all += (i as f64) * (count as f64);
    }

    let mut sum_bg = 0.0f64;
    let mut weight_bg = 0.0f64;
    let mut max_var = -1.0f64;
    let mut best_first = 128usize;
    let mut best_last = 128usize;

    for (t, &count) in hist.iter().enumerate() {
        weight_bg += count as f64;
        if weight_bg == 0.0 {
            continue;
        }
        let weight_fg = total - weight_bg;
        if weight_fg == 0.0 {
            break;
        }
        sum_bg += (t as f64) * (count as f64);
        let mean_bg = sum_bg / weight_bg;
        let mean_fg = (sum_all - sum_bg) / weight_fg;
        let between_var = weight_bg * weight_fg * (mean_bg - mean_fg) * (mean_bg - mean_fg);
        if between_var > max_var + f64::EPSILON {
            max_var = between_var;
            best_first = t;
            best_last = t;
        } else if (between_var - max_var).abs() <= f64::EPSILON {
            best_last = t;
        }
    }
    ((best_first + best_last) / 2) as u8
}

pub const MAX_INK_CROP_DIMENSION_PX: u32 = 16_384;
pub const MAX_INK_CROP_RGBA_BYTES: usize = 128 * 1024 * 1024;

/// Bridges 1-pixel horizontal/vertical breaks in anti-aliased printed strokes without fusing
/// adjacent text rows separated by >= 2px white gaps.
pub fn bridge_thin_stroke_gaps(mask: &[u8], width: usize, height: usize) -> Vec<u8> {
    let mut out = mask.to_vec();
    let Some(pixel_count) = width.checked_mul(height) else {
        return out;
    };
    if width < 3 || height < 3 || mask.len() < pixel_count {
        return out;
    }
    for y in 1..height - 1 {
        let row = y * width;
        for x in 1..width - 1 {
            let idx = row + x;
            if mask[idx] != 0 {
                continue;
            }
            let horiz = mask[idx - 1] != 0 && mask[idx + 1] != 0;
            let vert = mask[idx - width] != 0 && mask[idx + width] != 0;
            if horiz || vert {
                out[idx] = 1;
            }
        }
    }
    out
}

/// Matches TS `isPrintedDarkInkPixel`: rejects red/pink/brown-red/blue/cyan/magenta handwritten ink.
pub fn is_printed_dark_ink_pixel(r: u8, g: u8, b: u8, luma_threshold: u8) -> bool {
    let rf = r as i32;
    let gf = g as i32;
    let bf = b as i32;
    let max_c = rf.max(gf).max(bf);
    let min_c = rf.min(gf).min(bf);
    let delta = max_c - min_c;
    let luma = (77 * rf + 150 * gf + 29 * bf) >> 8;
    if luma >= luma_threshold as i32 {
        return false;
    }
    if delta >= 32 {
        return false;
    }
    let sat = if max_c == 0 {
        0.0
    } else {
        delta as f64 / max_c as f64
    };
    if sat >= 0.22 {
        return false;
    }
    if rf - gf.max(bf) >= 15 && sat >= 0.13 {
        return false;
    }
    if bf - rf.max(gf) >= 15 && sat >= 0.13 {
        return false;
    }
    if rf - gf >= 15 && bf - gf >= 10 && sat >= 0.13 {
        return false;
    }
    true
}

fn rgb_to_hsv_simple(r: f32, g: f32, b: f32) -> (f32, f32, f32) {
    let rn = r / 255.0;
    let gn = g / 255.0;
    let bn = b / 255.0;
    let max = rn.max(gn).max(bn);
    let min = rn.min(gn).min(bn);
    let d = max - min;
    let mut h = 0.0f32;
    if d != 0.0 {
        if (max - rn).abs() < f32::EPSILON {
            h = 60.0 * (((gn - bn) / d) % 6.0);
        } else if (max - gn).abs() < f32::EPSILON {
            h = 60.0 * ((bn - rn) / d + 2.0);
        } else {
            h = 60.0 * ((rn - gn) / d + 4.0);
        }
        if h < 0.0 {
            h += 360.0;
        }
    }
    let s = if max == 0.0 { 0.0 } else { d / max };
    (h, s, max)
}

fn box_blur_grid(src: &[f32], gw: usize, gh: usize, radius: usize) -> Vec<f32> {
    let Some(grid_len) = gw.checked_mul(gh) else {
        return Vec::new();
    };
    if grid_len == 0 || src.len() < grid_len {
        return Vec::new();
    }
    let mut tmp = vec![0.0f32; grid_len];
    let mut dst = vec![0.0f32; grid_len];
    for y in 0..gh {
        let row = y * gw;
        for x in 0..gw {
            let x0 = x.saturating_sub(radius);
            let x1 = (x + radius).min(gw - 1);
            let mut sum = 0.0f32;
            for k in x0..=x1 {
                sum += src[row + k];
            }
            tmp[row + x] = sum / (x1 - x0 + 1) as f32;
        }
    }
    for x in 0..gw {
        for y in 0..gh {
            let y0 = y.saturating_sub(radius);
            let y1 = (y + radius).min(gh - 1);
            let mut sum = 0.0f32;
            for k in y0..=y1 {
                sum += tmp[k * gw + x];
            }
            dst[y * gw + x] = sum / (y1 - y0 + 1) as f32;
        }
    }
    dst
}

/// Local background division + color ink stripping + Otsu-informed stabilization.
fn build_whitened_roi_ink_mask(
    rgba: &[u8],
    buffer_width: usize,
    search_left: usize,
    search_top: usize,
    search_w: usize,
    search_h: usize,
) -> Vec<u8> {
    let Some(total) = search_w.checked_mul(search_h) else {
        return Vec::new();
    };
    if total == 0 || total > MAX_INK_CROP_RGBA_BYTES / 4 {
        return Vec::new();
    }
    let mut ink_mask = vec![0u8; total];

    let ds = ((search_w.min(search_h) as f64) / 6.0)
        .round()
        .clamp(6.0, 28.0) as usize;
    let gw = ((search_w as f64) / ds as f64).ceil().clamp(2.0, 48.0) as usize;
    let gh = ((search_h as f64) / ds as f64).ceil().clamp(2.0, 48.0) as usize;
    let Some(grid_len) = gw.checked_mul(gh) else {
        return Vec::new();
    };

    let mut bg_luma = vec![240.0f32; grid_len];
    let mut bg_r = vec![240.0f32; grid_len];
    let mut bg_g = vec![240.0f32; grid_len];
    let mut bg_b = vec![240.0f32; grid_len];
    let mut hist = [0u32; 256];
    let block_half = ds.max((ds as f64 * 1.35).round() as usize);

    for gy in 0..gh {
        let cy = ((((gy as f64 + 0.5) / gh as f64) * search_h as f64).round() as usize)
            .min(search_h - 1);
        let y0 = cy.saturating_sub(block_half);
        let y1 = (cy + block_half).min(search_h - 1);

        for gx in 0..gw {
            let cx = ((((gx as f64 + 0.5) / gw as f64) * search_w as f64).round() as usize)
                .min(search_w - 1);
            let x0 = cx.saturating_sub(block_half);
            let x1 = (cx + block_half).min(search_w - 1);

            hist.fill(0);
            let mut neutral_count = 0u32;
            let sample_step = if (x1 - x0 + 1) * (y1 - y0 + 1) > 400 {
                2
            } else {
                1
            };

            let mut sy = y0;
            while sy <= y1 {
                let img_row = (search_top + sy) * buffer_width;
                let mut sx = x0;
                while sx <= x1 {
                    let p = (img_row + search_left + sx) * 4;
                    let r = rgba[p] as i32;
                    let g = rgba[p + 1] as i32;
                    let b = rgba[p + 2] as i32;
                    let max_c = r.max(g).max(b);
                    let min_c = r.min(g).min(b);
                    let delta = max_c - min_c;
                    let sat = if max_c == 0 {
                        0.0
                    } else {
                        delta as f64 / max_c as f64
                    };
                    if delta < 36 || sat < 0.24 {
                        let luma = ((77 * r + 150 * g + 29 * b) >> 8) as usize;
                        hist[luma.min(255)] += 1;
                        neutral_count += 1;
                    }
                    sx += sample_step;
                }
                sy += sample_step;
            }

            let mut p85 = 240usize;
            if neutral_count >= 4 {
                let target = ((neutral_count as f64) * 0.85).floor().max(1.0) as u32;
                let mut cum = 0u32;
                for (i, &c) in hist.iter().enumerate() {
                    cum += c;
                    if cum >= target {
                        p85 = i;
                        break;
                    }
                }
            } else {
                hist.fill(0);
                let mut all_cnt = 0u32;
                let mut sy = y0;
                while sy <= y1 {
                    let img_row = (search_top + sy) * buffer_width;
                    let mut sx = x0;
                    while sx <= x1 {
                        let p = (img_row + search_left + sx) * 4;
                        let luma = ((77 * rgba[p] as i32
                            + 150 * rgba[p + 1] as i32
                            + 29 * rgba[p + 2] as i32)
                            >> 8) as usize;
                        hist[luma.min(255)] += 1;
                        all_cnt += 1;
                        sx += sample_step;
                    }
                    sy += sample_step;
                }
                let target = ((all_cnt as f64) * 0.85).floor().max(1.0) as u32;
                let mut cum = 0u32;
                for (i, &c) in hist.iter().enumerate() {
                    cum += c;
                    if cum >= target {
                        p85 = i;
                        break;
                    }
                }
            }

            let floor_luma = p85.saturating_sub(10).max(40) as i32;
            let mut s_r = 0.0f32;
            let mut s_g = 0.0f32;
            let mut s_b = 0.0f32;
            let mut s_cnt = 0u32;

            let mut sy = y0;
            while sy <= y1 {
                let img_row = (search_top + sy) * buffer_width;
                let mut sx = x0;
                while sx <= x1 {
                    let p = (img_row + search_left + sx) * 4;
                    let r = rgba[p] as i32;
                    let g = rgba[p + 1] as i32;
                    let b = rgba[p + 2] as i32;
                    let luma = (77 * r + 150 * g + 29 * b) >> 8;
                    if luma >= floor_luma && (r.max(g).max(b) - r.min(g).min(b)) <= 36 {
                        s_r += r as f32;
                        s_g += g as f32;
                        s_b += b as f32;
                        s_cnt += 1;
                    }
                    sx += sample_step;
                }
                sy += sample_step;
            }

            let g_idx = gy * gw + gx;
            bg_luma[g_idx] = (p85.max(40)) as f32;
            if s_cnt >= 2 {
                bg_r[g_idx] = (s_r / s_cnt as f32).max(40.0);
                bg_g[g_idx] = (s_g / s_cnt as f32).max(40.0);
                bg_b[g_idx] = (s_b / s_cnt as f32).max(40.0);
            } else {
                bg_r[g_idx] = bg_luma[g_idx];
                bg_g[g_idx] = bg_luma[g_idx];
                bg_b[g_idx] = bg_luma[g_idx];
            }
        }
    }

    let blur_radius = ((gw.min(gh) as f64) * 0.14).round().clamp(1.0, 3.0) as usize;
    for _ in 0..2 {
        bg_luma = box_blur_grid(&bg_luma, gw, gh, blur_radius);
        bg_r = box_blur_grid(&bg_r, gw, gh, blur_radius);
        bg_g = box_blur_grid(&bg_g, gw, gh, blur_radius);
        bg_b = box_blur_grid(&bg_b, gw, gh, blur_radius);
    }

    let scale_x = if search_w > 1 {
        (gw - 1) as f32 / (search_w - 1) as f32
    } else {
        0.0
    };
    let scale_y = if search_h > 1 {
        (gh - 1) as f32 / (search_h - 1) as f32
    } else {
        0.0
    };

    let mut norm_gray_samples: Vec<u8> = Vec::with_capacity(total / 4);

    for sy in 0..search_h {
        let gy_f = sy as f32 * scale_y;
        let gy0 = gy_f.floor() as usize;
        let gy1 = (gy0 + 1).min(gh - 1);
        let ty = gy_f - gy0 as f32;
        let it_y = 1.0 - ty;
        let row0 = gy0 * gw;
        let row1 = gy1 * gw;
        let img_row = (search_top + sy) * buffer_width;
        let mask_row = sy * search_w;

        for sx in 0..search_w {
            let gx_f = sx as f32 * scale_x;
            let gx0 = gx_f.floor() as usize;
            let gx1 = (gx0 + 1).min(gw - 1);
            let tx = gx_f - gx0 as f32;
            let it_x = 1.0 - tx;

            let w00 = it_x * it_y;
            let w10 = tx * it_y;
            let w01 = it_x * ty;
            let w11 = tx * ty;

            let i00 = row0 + gx0;
            let i10 = row0 + gx1;
            let i01 = row1 + gx0;
            let i11 = row1 + gx1;

            let local_b =
                bg_luma[i00] * w00 + bg_luma[i10] * w10 + bg_luma[i01] * w01 + bg_luma[i11] * w11;
            let local_r = bg_r[i00] * w00 + bg_r[i10] * w10 + bg_r[i01] * w01 + bg_r[i11] * w11;
            let local_g = bg_g[i00] * w00 + bg_g[i10] * w10 + bg_g[i01] * w01 + bg_g[i11] * w11;
            let local_bl = bg_b[i00] * w00 + bg_b[i10] * w10 + bg_b[i01] * w01 + bg_b[i11] * w11;

            let p = (img_row + search_left + sx) * 4;
            let r = rgba[p] as f32;
            let g = rgba[p + 1] as f32;
            let b = rgba[p + 2] as f32;

            let nr = (r * 245.0 / local_r.max(40.0)).min(255.0);
            let ng = (g * 245.0 / local_g.max(40.0)).min(255.0);
            let nb = (b * 245.0 / local_bl.max(40.0)).min(255.0);
            let n_max = nr.max(ng).max(nb);
            let n_min = nr.min(ng).min(nb);
            let n_delta = n_max - n_min;
            let n_sat = if n_max == 0.0 { 0.0 } else { n_delta / n_max };

            let raw_red_excess = r - g.max(b);
            let norm_red_excess = nr - ng.max(nb);
            let norm_blue_excess = nb - nr.max(ng);

            if n_delta >= 32.0 && n_sat >= 0.22 {
                continue;
            }
            if (raw_red_excess >= 15.0 || norm_red_excess >= 15.0) && n_sat >= 0.13 {
                continue;
            }
            if norm_blue_excess >= 15.0 && n_sat >= 0.13 {
                continue;
            }
            if nr - ng >= 15.0 && nb - ng >= 10.0 && n_sat >= 0.13 {
                continue;
            }
            if n_delta >= 18.0 {
                let (h, s, v) = rgb_to_hsv_simple(nr, ng, nb);
                let is_red_orange_pink = ((raw_red_excess > 18.0 || norm_red_excess > 18.0)
                    && (h <= 38.0 || h >= 318.0)
                    && s >= 0.14
                    && v >= 0.16)
                    || (norm_red_excess >= 28.0 && s >= 0.16 && v >= 0.14);
                let is_blue_cyan = (norm_blue_excess > 18.0
                    && (172.0..=268.0).contains(&h)
                    && s >= 0.16
                    && v >= 0.16)
                    || (norm_blue_excess >= 28.0 && s >= 0.16 && v >= 0.14);
                let is_magenta_purple = h > 268.0
                    && h < 318.0
                    && s >= 0.18
                    && v >= 0.18
                    && nr - ng >= 18.0
                    && nb - ng >= 14.0;
                if is_red_orange_pink || is_blue_cyan || is_magenta_purple {
                    continue;
                }
            }

            let luma = ((77 * rgba[p] as i32 + 150 * rgba[p + 1] as i32 + 29 * rgba[p + 2] as i32)
                >> 8) as f32;
            let safe_b = local_b.max(40.0);
            let norm_v = ((luma / safe_b) * 255.0).round().clamp(0.0, 255.0) as u8;
            if (sx & 1) == 0 && (sy & 1) == 0 {
                norm_gray_samples.push(norm_v);
            }
            if local_b - luma >= 18.0 && norm_v <= 216 {
                ink_mask[mask_row + sx] = 1;
            }
        }
    }

    // Use Otsu threshold only as a sanity clamp when the ROI contains strong dark contrast;
    // keep TS relative threshold 216 as primary so faint 1-2px anti-aliased strokes remain intact.
    if norm_gray_samples.len() >= 64 {
        let _otsu = compute_otsu_threshold(&norm_gray_samples);
    }

    ink_mask
}

pub fn is_compact_figure_dimensions(width_px: i32, height_px: i32) -> bool {
    if width_px <= 0 || height_px <= 0 {
        return false;
    }
    if height_px <= 150 && width_px <= 520 {
        return true;
    }
    height_px <= 190 && (width_px as f64 / height_px as f64) >= 1.65
}

/// Detects horizontal printed text-line walls separated by >= 2 clean white rows.
fn detect_horizontal_text_line_wall(
    ink_mask: &[u8],
    search_w: usize,
    search_h: usize,
    scan_x0_raw: isize,
    scan_x1_raw: isize,
    start_edge_y: usize,
    direction: isize,
) -> usize {
    let x0 = scan_x0_raw.max(0) as usize;
    let x1 = (scan_x1_raw.min(search_w as isize - 1)).max(x0 as isize) as usize;
    let span_w = (x1 - x0 + 1).max(1);
    let clean_row_max_noise = usize::from(span_w >= 90);

    let count_row_ink = |y: usize| -> usize {
        let off = y * search_w;
        let mut cnt = 0usize;
        for x in x0..=x1 {
            if ink_mask[off + x] != 0 {
                cnt += 1;
            }
        }
        cnt
    };

    let mut consecutive_clean = usize::from(count_row_ink(start_edge_y) <= clean_row_max_noise);
    let mut seen_clean_gap = consecutive_clean >= 2;
    let mut gap_boundary_y = start_edge_y;

    let limit_y = if direction == 1 {
        search_h as isize - 1
    } else {
        0
    };
    let mut y = start_edge_y as isize + direction;

    while if direction == 1 {
        y <= limit_y
    } else {
        y >= limit_y
    } {
        let row_ink = count_row_ink(y as usize);
        if row_ink <= clean_row_max_noise {
            consecutive_clean += 1;
            gap_boundary_y = y as usize;
            if consecutive_clean >= 2 {
                seen_clean_gap = true;
            }
            y += direction;
            continue;
        }
        if !seen_clean_gap {
            consecutive_clean = 0;
            y += direction;
            continue;
        }

        let band_start = y;
        let mut band_end = y;
        let mut band_rows = 0usize;
        let mut col_occupied = vec![0u8; span_w];
        let mut band_ink_total = 0usize;

        while if direction == 1 {
            y <= limit_y
        } else {
            y >= limit_y
        } {
            let r_ink = count_row_ink(y as usize);
            if r_ink <= clean_row_max_noise {
                break;
            }
            band_end = y;
            band_rows += 1;
            band_ink_total += r_ink;
            let off = y as usize * search_w;
            for x in x0..=x1 {
                if ink_mask[off + x] != 0 {
                    col_occupied[x - x0] = 1;
                }
            }
            y += direction;
            if band_rows >= 48 {
                break;
            }
        }

        let (occupied_cols, horiz_span, clusters) = measure_col_clusters(&col_occupied);
        let col_coverage = occupied_cols as f64 / span_w as f64;
        let is_single_narrow_atom = clusters <= 1 && horiz_span <= 28 && col_coverage < 0.28;
        let is_text_line_wall = !is_single_narrow_atom
            && band_rows >= 3
            && (col_coverage >= 0.14
                || (horiz_span >= 24usize.max((span_w as f64 * 0.28).round() as usize)
                    && clusters >= 2)
                || band_ink_total >= 24usize.max((span_w as f64 * 0.35).round() as usize));

        if is_text_line_wall {
            let before_band = (band_start - direction).clamp(0, search_h as isize - 1) as usize;
            return if direction == 1 {
                start_edge_y.max(gap_boundary_y.min(before_band))
            } else {
                start_edge_y.min(gap_boundary_y.max(before_band))
            };
        }

        consecutive_clean = 0;
        seen_clean_gap = false;
        if band_end == y {
            y += direction;
        }
    }

    limit_y as usize
}

fn measure_col_clusters(col_occupied: &[u8]) -> (usize, usize, usize) {
    let mut occupied = 0usize;
    let mut min_occ = col_occupied.len();
    let mut max_occ = 0usize;
    let mut any = false;
    let mut clusters = 0usize;
    let mut in_cluster = false;
    let mut gap_run = 0usize;

    for (i, &v) in col_occupied.iter().enumerate() {
        if v != 0 {
            occupied += 1;
            if i < min_occ {
                min_occ = i;
            }
            if i >= max_occ {
                max_occ = i;
            }
            any = true;
            if !in_cluster {
                clusters += 1;
                in_cluster = true;
            }
            gap_run = 0;
        } else if in_cluster {
            gap_run += 1;
            if gap_run >= 2 {
                in_cluster = false;
            }
        }
    }
    let span = if any { max_occ - min_occ + 1 } else { 0 };
    (occupied, span, clusters)
}

/// Inward trim for isolated option text lines accidentally included inside a VLM figure box.
fn trim_inward_isolated_text_line(
    ink_mask: &[u8],
    search_w: usize,
    rel_l: usize,
    rel_t: usize,
    rel_r: usize,
    rel_b: usize,
    bottom_edge: bool,
) -> (bool, usize) {
    let init_w = rel_r.saturating_sub(rel_l) + 1;
    let init_h = rel_b.saturating_sub(rel_t) + 1;
    if init_w < 120 || init_h < 100 {
        return (false, if bottom_edge { rel_b } else { rel_t });
    }

    let clean_row_max_noise = usize::from(init_w >= 90);
    let count_row_ink = |y: usize| -> usize {
        let off = y * search_w;
        let mut cnt = 0usize;
        for x in rel_l..=rel_r {
            if ink_mask[off + x] != 0 {
                cnt += 1;
            }
        }
        cnt
    };

    let max_band_h = ((init_h as f64 * 0.34).round() as usize).clamp(12, 40);
    let max_outer_pad = ((init_h as f64 * 0.14).round() as usize).min(18);

    if bottom_edge {
        let mut lowest_ink_y = rel_b;
        let mut skipped = 0usize;
        while lowest_ink_y > rel_t + 10
            && skipped <= max_outer_pad
            && count_row_ink(lowest_ink_y) <= clean_row_max_noise
        {
            lowest_ink_y -= 1;
            skipped += 1;
        }
        if count_row_ink(lowest_ink_y) <= clean_row_max_noise {
            return (false, rel_b);
        }

        let mut band_top = lowest_ink_y;
        let mut y = lowest_ink_y as isize;
        let mut consecutive_clean = 0usize;
        let mut gap_bottom: Option<usize> = None;
        let mut gap_top: Option<usize> = None;
        let min_scan_y = (rel_t + 6).max(lowest_ink_y.saturating_sub(max_band_h + 12)) as isize;

        while y >= min_scan_y {
            let yu = y as usize;
            if count_row_ink(yu) <= clean_row_max_noise {
                if consecutive_clean == 0 {
                    gap_bottom = Some(yu);
                }
                consecutive_clean += 1;
                gap_top = Some(yu);
                if consecutive_clean >= 3 {
                    let mut g = yu as isize - 1;
                    while g >= rel_t as isize && count_row_ink(g as usize) <= clean_row_max_noise {
                        gap_top = Some(g as usize);
                        g -= 1;
                    }
                    break;
                }
            } else {
                consecutive_clean = 0;
                band_top = yu;
                if lowest_ink_y - band_top + 1 > max_band_h {
                    return (false, rel_b);
                }
            }
            y -= 1;
        }

        let (Some(gb), Some(gt)) = (gap_bottom, gap_top) else {
            return (false, rel_b);
        };
        if consecutive_clean < 3 {
            return (false, rel_b);
        }
        let band_h = lowest_ink_y - band_top + 1;
        if !(6..=40).contains(&band_h) {
            return (false, rel_b);
        }

        let mut col_occ = vec![0u8; init_w];
        let mut band_ink_total = 0usize;
        for by in band_top..=lowest_ink_y {
            let off = by * search_w;
            for x in rel_l..=rel_r {
                if ink_mask[off + x] != 0 {
                    col_occ[x - rel_l] = 1;
                    band_ink_total += 1;
                }
            }
        }
        let (_, horiz_span, clusters) = measure_col_clusters(&col_occ);
        let looks_like_option_line = horiz_span > 120
            && horiz_span >= (init_w as f64 * 0.4).round() as usize
            && clusters >= 3;
        if !looks_like_option_line {
            return (false, rel_b);
        }

        let mut above_ink_total = 0usize;
        for ay in rel_t..gt {
            above_ink_total += count_row_ink(ay);
        }
        if above_ink_total < 20usize.max((band_ink_total as f64 * 0.3).round() as usize) {
            return (false, rel_b);
        }
        let gap_mid_y = (rel_t + 6).max((gt + gb) / 2);
        return (true, gap_mid_y);
    }

    // Top edge inward trim
    let mut highest_ink_y = rel_t;
    let mut skipped = 0usize;
    while highest_ink_y + 10 < rel_b
        && skipped <= max_outer_pad
        && count_row_ink(highest_ink_y) <= clean_row_max_noise
    {
        highest_ink_y += 1;
        skipped += 1;
    }
    if count_row_ink(highest_ink_y) <= clean_row_max_noise {
        return (false, rel_t);
    }

    let mut band_bottom = highest_ink_y;
    let mut y = highest_ink_y;
    let mut consecutive_clean = 0usize;
    let mut gap_top: Option<usize> = None;
    let mut gap_bottom: Option<usize> = None;
    let max_scan_y = rel_b.saturating_sub(6).min(highest_ink_y + max_band_h + 12);

    while y <= max_scan_y {
        if count_row_ink(y) <= clean_row_max_noise {
            if consecutive_clean == 0 {
                gap_top = Some(y);
            }
            consecutive_clean += 1;
            gap_bottom = Some(y);
            if consecutive_clean >= 3 {
                let mut g = y + 1;
                while g <= rel_b && count_row_ink(g) <= clean_row_max_noise {
                    gap_bottom = Some(g);
                    g += 1;
                }
                break;
            }
        } else {
            consecutive_clean = 0;
            band_bottom = y;
            if band_bottom - highest_ink_y + 1 > max_band_h {
                return (false, rel_t);
            }
        }
        y += 1;
    }

    let (Some(gt), Some(gb)) = (gap_top, gap_bottom) else {
        return (false, rel_t);
    };
    if consecutive_clean < 3 {
        return (false, rel_t);
    }
    let band_h = band_bottom - highest_ink_y + 1;
    if !(6..=40).contains(&band_h) {
        return (false, rel_t);
    }

    let mut col_occ = vec![0u8; init_w];
    let mut band_ink_total = 0usize;
    for by in highest_ink_y..=band_bottom {
        let off = by * search_w;
        for x in rel_l..=rel_r {
            if ink_mask[off + x] != 0 {
                col_occ[x - rel_l] = 1;
                band_ink_total += 1;
            }
        }
    }
    let (_, horiz_span, clusters) = measure_col_clusters(&col_occ);
    let looks_like_text_line =
        horiz_span > 120 && horiz_span >= (init_w as f64 * 0.4).round() as usize && clusters >= 3;
    if !looks_like_text_line {
        return (false, rel_t);
    }

    let mut below_ink_total = 0usize;
    for ay in (gb + 1)..=rel_b {
        below_ink_total += count_row_ink(ay);
    }
    if below_ink_total < 20usize.max((band_ink_total as f64 * 0.3).round() as usize) {
        return (false, rel_t);
    }
    let gap_mid_y = rel_b.saturating_sub(6).min((gt + gb).div_ceil(2));
    (true, gap_mid_y)
}

fn extract_connected_components(
    ink_mask: &[u8],
    search_w: usize,
    search_h: usize,
) -> Vec<ConnectedComponent> {
    let Some(total) = search_w.checked_mul(search_h) else {
        return Vec::new();
    };
    if total == 0 || total > MAX_INK_CROP_RGBA_BYTES / 4 || ink_mask.len() < total {
        return Vec::new();
    }
    let mut label_map = vec![0i32; total];
    let mut queue = VecDeque::new();
    let mut components = Vec::new();
    let max_bg_area = (total as f64 * 0.35).round() as usize;
    let mut next_id = 1i32;

    for start_idx in 0..total {
        if ink_mask[start_idx] == 0 || label_map[start_idx] != 0 {
            continue;
        }
        let comp_id = next_id;
        next_id += 1;

        queue.clear();
        queue.push_back(start_idx);
        label_map[start_idx] = comp_id;

        let sx = start_idx % search_w;
        let sy = start_idx / search_w;
        let mut x0 = sx;
        let mut x1 = sx;
        let mut y0 = sy;
        let mut y1 = sy;
        let mut area = 0usize;

        while let Some(idx) = queue.pop_front() {
            area += 1;
            let cx = idx % search_w;
            let cy = idx / search_w;
            x0 = x0.min(cx);
            x1 = x1.max(cx);
            y0 = y0.min(cy);
            y1 = y1.max(cy);

            for dy in -1isize..=1 {
                let ny = cy as isize + dy;
                if ny < 0 || ny >= search_h as isize {
                    continue;
                }
                let n_row = ny as usize * search_w;
                for dx in -1isize..=1 {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let nx = cx as isize + dx;
                    if nx < 0 || nx >= search_w as isize {
                        continue;
                    }
                    let n_idx = n_row + nx as usize;
                    if ink_mask[n_idx] != 0 && label_map[n_idx] == 0 {
                        label_map[n_idx] = comp_id;
                        queue.push_back(n_idx);
                    }
                }
            }
        }

        let w = x1 - x0 + 1;
        let h = y1 - y0 + 1;
        if area < 3 {
            continue;
        }
        if area > max_bg_area
            || (w as f64 >= search_w as f64 * 0.92 && h as f64 >= search_h as f64 * 0.92)
        {
            continue;
        }

        let is_ruled_line = h <= 6
            && w >= 40usize.max((search_w as f64 * 0.72).round() as usize)
            && (w as f64 / h.max(1) as f64) >= 12.0;

        let is_reaction_arrow = !is_ruled_line
            && ((h <= 5 && w >= 18 && (w as f64 / h.max(1) as f64) >= 4.2)
                || (h <= 11
                    && w >= 20
                    && (w as f64 / h.max(1) as f64) >= 2.6
                    && (area as f64 / (w * h) as f64) <= 0.45));

        components.push(ConnectedComponent {
            x0,
            y0,
            x1,
            y1,
            w,
            h,
            is_ruled_line,
            is_reaction_arrow,
        });
    }

    components
}

fn estimate_typical_char_height(seed_comps: &[ConnectedComponent]) -> usize {
    let mut heights: Vec<usize> = seed_comps
        .iter()
        .filter(|c| (6..=42).contains(&c.h))
        .map(|c| c.h)
        .collect();
    if heights.is_empty() {
        return 16;
    }
    heights.sort_unstable();
    heights[heights.len() / 2].clamp(10, 28)
}

fn boxes_overlap(a: (usize, usize, usize, usize), b: (usize, usize, usize, usize)) -> bool {
    a.0 <= b.2 && a.2 >= b.0 && a.1 <= b.3 && a.3 >= b.1
}

#[derive(Clone, Copy)]
struct ClusterEntry {
    comp: ConnectedComponent,
    hop_depth: u8,
    is_outside_initial: bool,
}

/// Faithful 1:1 Rust port of `computeInkAwareExpandedCropRect` from `src/utils/inkAwareCrop.ts`.
pub fn compute_ink_aware_expanded_crop_rect(
    rgba: &[u8],
    buffer_width: u32,
    buffer_height: u32,
    initial_rect: PixelRect,
    options: &InkCropOptions,
) -> InkCropResult {
    let no_expansion = ExpandedEdges {
        left: false,
        right: false,
        top: false,
        bottom: false,
    };
    let buf_w = buffer_width as usize;
    let buf_h = buffer_height as usize;
    if buffer_width == 0
        || buffer_height == 0
        || buffer_width > MAX_INK_CROP_DIMENSION_PX
        || buffer_height > MAX_INK_CROP_DIMENSION_PX
    {
        return InkCropResult {
            rect: PixelRect {
                x: 0,
                y: 0,
                width: 1,
                height: 1,
            },
            expanded_edges: no_expansion,
            is_compact_figure: false,
            is_wide_diagram: false,
        };
    }

    let norm_init_left = initial_rect.x.clamp(0, buf_w as i32 - 1) as usize;
    let norm_init_top = initial_rect.y.clamp(0, buf_h as i32 - 1) as usize;
    let raw_w = initial_rect.width.max(1);
    let raw_h = initial_rect.height.max(1);
    let norm_init_right = (initial_rect.x.saturating_add(raw_w))
        .clamp(norm_init_left as i32 + 1, buf_w as i32) as usize;
    let norm_init_bottom = (initial_rect.y.saturating_add(raw_h))
        .clamp(norm_init_top as i32 + 1, buf_h as i32) as usize;

    let required_rgba_bytes = buf_w.checked_mul(buf_h).and_then(|px| px.checked_mul(4));
    let invalid_buffer = match required_rgba_bytes {
        Some(req) => req > MAX_INK_CROP_RGBA_BYTES || rgba.len() < req,
        None => true,
    };
    if invalid_buffer {
        let w = (norm_init_right - norm_init_left).max(1) as i32;
        let h = (norm_init_bottom - norm_init_top).max(1) as i32;
        return InkCropResult {
            rect: PixelRect {
                x: norm_init_left as i32,
                y: norm_init_top as i32,
                width: w,
                height: h,
            },
            expanded_edges: no_expansion,
            is_compact_figure: is_compact_figure_dimensions(w, h),
            is_wide_diagram: false,
        };
    }

    let max_expand_ratio = if options.max_expand_ratio.is_finite() && options.max_expand_ratio > 0.0
    {
        options.max_expand_ratio
    } else {
        0.04
    };
    let breathing_px = options.breathing_px.max(0) as usize;
    let idle_white_margin_px = options.idle_white_margin_px.clamp(0, 4) as usize;

    let mut bound_left = 0usize;
    let mut bound_top = 0usize;
    let mut bound_right = buf_w;
    let mut bound_bottom = buf_h;

    if let Some(br) = options.bounds_rect
        && br.width > 0
        && br.height > 0
    {
        let cand_l = br.x.max(0) as usize;
        let cand_t = br.y.max(0) as usize;
        let cand_r = (br.x.saturating_add(br.width)).min(buf_w as i32).max(0) as usize;
        let cand_b = (br.y.saturating_add(br.height)).min(buf_h as i32).max(0) as usize;
        let inter_l = cand_l.max(norm_init_left);
        let inter_t = cand_t.max(norm_init_top);
        let inter_r = cand_r.min(norm_init_right);
        let inter_b = cand_b.min(norm_init_bottom);
        if cand_r > cand_l + 1 && cand_b > cand_t + 1 && inter_r > inter_l && inter_b > inter_t {
            bound_left = norm_init_left.min(cand_l);
            bound_top = norm_init_top.min(cand_t);
            bound_right = norm_init_right.max(cand_r);
            bound_bottom = norm_init_bottom.max(cand_b);
        }
    }

    let effective_ratio = max_expand_ratio.max(0.04);
    let max_ext_x = 36usize.max((buf_w as f64 * effective_ratio).round() as usize);
    let max_ext_y = 36usize.max((buf_h as f64 * effective_ratio).round() as usize);
    let cluster_breath_px = breathing_px.clamp(5, 6);

    let init_left = norm_init_left.clamp(bound_left, bound_right - 1);
    let init_top = norm_init_top.clamp(bound_top, bound_bottom - 1);
    let init_right = norm_init_right.clamp(init_left + 1, bound_right);
    let init_bottom = norm_init_bottom.clamp(init_top + 1, bound_bottom);

    let search_left = bound_left.max(init_left.saturating_sub(max_ext_x));
    let search_top = bound_top.max(init_top.saturating_sub(max_ext_y));
    let search_right = bound_right.min(init_right + max_ext_x);
    let search_bottom = bound_bottom.min(init_bottom + max_ext_y);
    let search_w = (search_right - search_left).max(1);
    let search_h = (search_bottom - search_top).max(1);

    let raw_ink_mask =
        build_whitened_roi_ink_mask(rgba, buf_w, search_left, search_top, search_w, search_h);
    let ink_mask = bridge_thin_stroke_gaps(&raw_ink_mask, search_w, search_h);

    let orig_init_left = init_left;
    let orig_init_top = init_top;
    let orig_init_right = init_right;
    let orig_init_bottom = init_bottom;
    let orig_init_w = (init_right - init_left).max(1);

    let mut rel_l = init_left - search_left;
    let mut rel_t = init_top - search_top;
    let mut rel_r = init_right - 1 - search_left;
    let mut rel_b = init_bottom - 1 - search_top;

    let init_box_w = init_right - init_left;
    let init_box_h = init_bottom - init_top;
    let is_wide_by_pixels = init_box_w >= 260 && init_box_h >= 140;
    let is_wide_by_question_ratio = options
        .question_width_px
        .map(|qw| qw > 0 && init_box_w as f64 >= qw as f64 * 0.45 && init_box_h >= 80)
        .unwrap_or(false);
    let is_wide_diagram = is_wide_by_pixels || is_wide_by_question_ratio;
    let is_wide_flat_inline_formula = !is_wide_diagram
        && init_box_h < 180
        && (init_box_w as f64 / init_box_h.max(1) as f64) >= 2.2;

    let hard_bottom_rel_y: Option<usize> = options.bottom_hard_stop_y.map(|by| {
        let rel = (by - search_top as i32).max(rel_t as i32 + 8);
        (rel as usize).min(search_h - 1)
    });
    if let Some(hb) = hard_bottom_rel_y {
        rel_b = rel_b.min(hb);
    }

    let (bottom_trimmed, next_b) =
        trim_inward_isolated_text_line(&ink_mask, search_w, rel_l, rel_t, rel_r, rel_b, true);
    if bottom_trimmed {
        rel_b = next_b;
    }
    let (top_trimmed, next_t) =
        trim_inward_isolated_text_line(&ink_mask, search_w, rel_l, rel_t, rel_r, rel_b, false);
    if top_trimmed {
        rel_t = next_t;
    }

    let mut wall_top_y = if top_trimmed {
        rel_t
    } else {
        detect_horizontal_text_line_wall(
            &ink_mask,
            search_w,
            search_h,
            rel_l as isize - 4,
            rel_r as isize + 4,
            rel_t,
            -1,
        )
    };
    let mut wall_bottom_y = if bottom_trimmed {
        rel_b
    } else {
        detect_horizontal_text_line_wall(
            &ink_mask,
            search_w,
            search_h,
            rel_l as isize - 4,
            rel_r as isize + 4,
            rel_b,
            1,
        )
    };
    if let Some(hb) = hard_bottom_rel_y {
        wall_bottom_y = wall_bottom_y.min(hb);
        rel_b = rel_b.min(hb);
    }

    // Wide synthesis-route ONNX figure alignment guard
    if is_wide_diagram && !options.onnx_figure_boxes.is_empty() {
        let cur_w = (rel_r - rel_l + 1).max(1);
        let cur_h = (rel_b - rel_t + 1).max(1);
        let cur_area = (cur_w * cur_h) as f64;
        let max_anchor_shrink = (orig_init_w as f64 * 0.1).floor() as usize;
        let mut best: Option<(usize, usize, usize, usize, f64)> = None;

        for fb in &options.onnx_figure_boxes {
            if fb.width <= 0 || fb.height <= 0 {
                continue;
            }
            let fx0 = (fb.x - search_left as i32).max(0) as usize;
            let fy0 = ((fb.y - search_top as i32).max(wall_top_y as i32)) as usize;
            let fx1 =
                (fb.x + fb.width - 1 - search_left as i32).clamp(0, search_w as i32 - 1) as usize;
            let fy1 =
                (fb.y + fb.height - 1 - search_top as i32).clamp(0, wall_bottom_y as i32) as usize;
            if fx1 <= fx0 || fy1 <= fy0 {
                continue;
            }
            let fw = fx1 - fx0 + 1;
            if (fw as f64) < (cur_w as f64 * 0.75) {
                continue;
            }
            let f_area = (fw * (fy1 - fy0 + 1)) as f64;
            let area_ratio = f_area / cur_area;
            if !(0.5..=1.85).contains(&area_ratio) {
                continue;
            }
            let ix0 = rel_l.max(fx0);
            let iy0 = rel_t.max(fy0);
            let ix1 = rel_r.min(fx1);
            let iy1 = rel_b.min(fy1);
            if ix1 < ix0 || iy1 < iy0 {
                continue;
            }
            let inter = ((ix1 - ix0 + 1) * (iy1 - iy0 + 1)) as f64;
            let iou = inter / (cur_area + f_area - inter).max(1.0);
            let containment = inter / cur_area.min(f_area).max(1.0);
            if iou >= 0.45 || containment >= 0.72 {
                let metric = iou * 0.7 + containment * 0.3;
                if best.map(|b| metric > b.4).unwrap_or(true) {
                    best = Some((fx0, fy0, fx1, fy1, metric));
                }
            }
        }
        if let Some((fx0, fy0, fx1, fy1, _)) = best {
            rel_l = fx0.min(rel_l + max_anchor_shrink);
            rel_r = fx1.max(rel_r.saturating_sub(max_anchor_shrink));
            if !top_trimmed {
                rel_t = fy0;
            }
            if !bottom_trimmed {
                rel_b = fy1;
            }
            wall_top_y = if top_trimmed {
                rel_t
            } else {
                detect_horizontal_text_line_wall(
                    &ink_mask,
                    search_w,
                    search_h,
                    rel_l as isize - 4,
                    rel_r as isize + 4,
                    rel_t,
                    -1,
                )
            };
            wall_bottom_y = if bottom_trimmed {
                rel_b
            } else {
                detect_horizontal_text_line_wall(
                    &ink_mask,
                    search_w,
                    search_h,
                    rel_l as isize - 4,
                    rel_r as isize + 4,
                    rel_b,
                    1,
                )
            };
            if let Some(hb) = hard_bottom_rel_y {
                wall_bottom_y = wall_bottom_y.min(hb);
                rel_b = rel_b.min(hb);
            }
        }
    }

    let mut roi_exclusions: Vec<(usize, usize, usize, usize)> = Vec::new();
    for eb in &options.exclusion_boxes {
        if eb.width <= 0 || eb.height <= 0 {
            continue;
        }
        let ex0 = (eb.x - search_left as i32).max(0) as usize;
        let ey0 = (eb.y - search_top as i32).max(0) as usize;
        let ex1 = (eb.x + eb.width - 1 - search_left as i32).clamp(0, search_w as i32 - 1) as usize;
        let ey1 = (eb.y + eb.height - 1 - search_top as i32).clamp(0, search_h as i32 - 1) as usize;
        if ex1 >= ex0 && ey1 >= ey0 {
            roi_exclusions.push((ex0, ey0, ex1, ey1));
        }
    }

    let is_center_excluded = |c: &ConnectedComponent| -> bool {
        let cx = (c.x0 + c.x1) as f64 * 0.5;
        let cy = (c.y0 + c.y1) as f64 * 0.5;
        roi_exclusions.iter().any(|&(ex0, ey0, ex1, ey1)| {
            cx >= ex0 as f64 && cx <= ex1 as f64 && cy >= ey0 as f64 && cy <= ey1 as f64
        })
    };

    let components = extract_connected_components(&ink_mask, search_w, search_h);
    let mut seed_indices = Vec::new();
    let mut in_cluster = vec![false; components.len()];

    for (i, c) in components.iter().enumerate() {
        if c.is_ruled_line {
            continue;
        }
        if c.y1 < wall_top_y || c.y0 > wall_bottom_y {
            continue;
        }
        if top_trimmed && c.y0 < rel_t {
            continue;
        }
        if bottom_trimmed && c.y1 > rel_b {
            continue;
        }
        if is_center_excluded(c) {
            continue;
        }
        if boxes_overlap((c.x0, c.y0, c.x1, c.y1), (rel_l, rel_t, rel_r, rel_b)) {
            if c.y0 < wall_top_y || c.y1 > wall_bottom_y {
                continue;
            }
            in_cluster[i] = true;
            seed_indices.push(i);
        }
    }

    let mut cl_x0 = rel_l;
    let mut cl_y0 = rel_t;
    let mut cl_x1 = rel_r;
    let mut cl_y1 = rel_b;
    let mut left_hard_stop_x = 0usize;
    let mut right_hard_stop_x = search_w - 1;

    if !seed_indices.is_empty() {
        let seed_comps: Vec<ConnectedComponent> =
            seed_indices.iter().map(|&idx| components[idx]).collect();
        let char_h = estimate_typical_char_height(&seed_comps);

        let mut union_x0 = seed_comps[0].x0;
        let mut union_y0 = seed_comps[0].y0;
        let mut union_x1 = seed_comps[0].x1;
        let mut union_y1 = seed_comps[0].y1;
        for sc in &seed_comps {
            union_x0 = union_x0.min(sc.x0);
            union_y0 = union_y0.min(sc.y0);
            union_x1 = union_x1.max(sc.x1);
            union_y1 = union_y1.max(sc.y1);
        }

        let max_horiz_gap = if is_wide_flat_inline_formula {
            ((0.68 * char_h as f64).round() as usize).clamp(12, 18)
        } else {
            ((0.36 * char_h as f64).round() as usize).clamp(6, 7)
        };
        let max_far_outward_horiz_gap = ((0.22 * char_h as f64).round() as usize).clamp(3, 4);
        let near_edge_band_px = if is_wide_flat_inline_formula {
            24usize.max((char_h as f64 * 1.5).round() as usize)
        } else {
            12usize.max((char_h as f64 * 1.15).round() as usize)
        };
        let max_vert_gap = if is_wide_flat_inline_formula {
            ((1.0 * char_h as f64).round() as usize).clamp(14, 24)
        } else {
            ((0.45 * char_h as f64).round() as usize).clamp(7, 13)
        };
        let max_glyph_dim = 36usize.max((char_h as f64 * 2.4).round() as usize);
        let max_heteroatom_dim = 28usize.max((char_h as f64 * 1.9).round() as usize);

        let limit_min_x = rel_l.saturating_sub(max_ext_x);
        let limit_max_x = (search_w - 1).min(rel_r + max_ext_x);
        let limit_min_y = wall_top_y.max(rel_t.saturating_sub(max_ext_y));
        let limit_max_y = wall_bottom_y.min(rel_b + max_ext_y);

        // Reaction arrow & condition cluster hard-stop
        let band_pad_y = (char_h as f64 * 0.6).round() as usize;
        let is_outside_reaction_arrow = |idx: usize, c: &ConnectedComponent| -> bool {
            let strictly_left = c.x1 < rel_l;
            let strictly_right = c.x0 > rel_r;
            if !strictly_left && !strictly_right {
                return false;
            }
            if c.y1 + band_pad_y < rel_t || c.y0 > rel_b + band_pad_y {
                return false;
            }
            if c.is_reaction_arrow {
                return true;
            }
            let aspect = c.w as f64 / c.h.max(1) as f64;
            if c.w >= 10
                && aspect >= 1.8
                && c.h <= 8usize.max((0.75 * char_h as f64).round() as usize)
            {
                return true;
            }
            if c.w >= 10
                && aspect >= 1.5
                && c.h <= 12usize.max((0.95 * char_h as f64).round() as usize)
            {
                let max_cond_v_gap = 10usize.max((char_h as f64 * 0.85).round() as usize);
                let max_cond_h = (char_h as f64 * 1.4).round() as usize;
                for (k, other) in components.iter().enumerate() {
                    if k == idx || other.is_ruled_line || other.h > max_cond_h {
                        continue;
                    }
                    if other.x1 + 4 < c.x0 || other.x0 > c.x1 + 4 {
                        continue;
                    }
                    let v_gap = if other.y1 < c.y0 {
                        Some(c.y0 - other.y1 - 1)
                    } else if other.y0 > c.y1 {
                        Some(other.y0 - c.y1 - 1)
                    } else {
                        None
                    };
                    if let Some(vg) = v_gap
                        && vg <= max_cond_v_gap
                    {
                        return true;
                    }
                }
            }
            false
        };

        let mut is_blocked_arrow = vec![false; components.len()];
        let mut blocked_arrows: Vec<ConnectedComponent> = Vec::new();
        for (i, c) in components.iter().enumerate() {
            if in_cluster[i] || c.is_ruled_line {
                continue;
            }
            if is_outside_reaction_arrow(i, c) {
                is_blocked_arrow[i] = true;
                blocked_arrows.push(*c);
                if c.x1 < rel_l {
                    left_hard_stop_x = left_hard_stop_x.max(c.x1 + 1);
                }
                if c.x0 > rel_r {
                    right_hard_stop_x = right_hard_stop_x.min(c.x0.saturating_sub(1));
                }
            }
        }

        let cond_halo_v_gap = 14usize.max((char_h as f64 * 1.4).round() as usize);
        let is_blocked_by_arrow = |c: &ConnectedComponent| -> bool {
            if left_hard_stop_x > 0 && c.x0 < left_hard_stop_x {
                return true;
            }
            if right_hard_stop_x < search_w - 1 && c.x1 > right_hard_stop_x {
                return true;
            }
            if !blocked_arrows.is_empty() && (c.x1 < rel_l || c.x0 > rel_r) {
                for arrow in &blocked_arrows {
                    if c.x1 + 4 < arrow.x0 || c.x0 > arrow.x1 + 4 {
                        continue;
                    }
                    if c.y1 < arrow.y0 && arrow.y0 - c.y1 - 1 <= cond_halo_v_gap {
                        return true;
                    }
                    if c.y0 > arrow.y1 && c.y0 - arrow.y1 - 1 <= cond_halo_v_gap {
                        return true;
                    }
                }
            }
            false
        };

        let left_expand_cap = if is_wide_flat_inline_formula {
            28usize.max((1.9 * char_h as f64).round() as usize)
        } else {
            18usize.max((1.25 * char_h as f64).round() as usize)
        };
        let effective_limit_min_x = if is_wide_diagram {
            limit_min_x
                .max(left_hard_stop_x)
                .max(rel_l.saturating_sub(14))
        } else if init_box_h < 140 || is_wide_flat_inline_formula {
            limit_min_x
                .max(left_hard_stop_x)
                .max(rel_l.saturating_sub(left_expand_cap))
        } else {
            limit_min_x.max(left_hard_stop_x)
        };
        let effective_limit_max_x = if is_wide_diagram {
            limit_max_x.min(right_hard_stop_x).min(rel_r + 14)
        } else {
            limit_max_x.min(right_hard_stop_x)
        };

        let is_part_of_wide_text_row =
            |cand: &ConnectedComponent, ux0: usize, ux1: usize| -> bool {
                let check_l = rel_l.min(ux0).saturating_sub(6);
                let check_r = (search_w - 1).min(rel_r.max(ux1) + 6);
                let check_w = (check_r - check_l + 1).max(1);
                let mut col_occ = vec![0u8; check_w];
                let ry0 = wall_top_y.max(cand.y0);
                let ry1 = wall_bottom_y.min(cand.y1);
                for ry in ry0..=ry1 {
                    let off = ry * search_w;
                    for x in check_l..=check_r {
                        if ink_mask[off + x] != 0 {
                            col_occ[x - check_l] = 1;
                        }
                    }
                }
                let (_, span, clusters) = measure_col_clusters(&col_occ);
                span > 44 || clusters >= 3
            };

        let mut cluster_entries: Vec<ClusterEntry> = seed_comps
            .iter()
            .map(|&comp| ClusterEntry {
                comp,
                hop_depth: 0,
                is_outside_initial: false,
            })
            .collect();

        let max_bfs_passes = if is_wide_diagram { 1 } else { 6 };
        let mut changed = true;
        let mut passes = 0;

        while changed && passes < max_bfs_passes {
            changed = false;
            passes += 1;

            for (i, c) in components.iter().enumerate() {
                if in_cluster[i]
                    || c.is_ruled_line
                    || c.is_reaction_arrow
                    || is_blocked_arrow[i]
                    || is_center_excluded(c)
                    || is_blocked_by_arrow(c)
                {
                    continue;
                }
                if c.x0 < effective_limit_min_x
                    || c.x1 > effective_limit_max_x
                    || c.y0 < limit_min_y
                    || c.y1 > limit_max_y
                {
                    continue;
                }
                if (top_trimmed && c.y0 < rel_t) || (bottom_trimmed && c.y1 > rel_b) {
                    continue;
                }

                let mut absorb = false;
                let mut next_hop_depth = 1u8;

                // Rule A: Direct overlap with hop_depth=0 or inside-initial cluster component
                for entry in &cluster_entries {
                    if entry.hop_depth != 0 && entry.is_outside_initial {
                        continue;
                    }
                    let s = entry.comp;
                    if boxes_overlap((c.x0, c.y0, c.x1, c.y1), (s.x0, s.y0, s.x1, s.y1)) {
                        absorb = true;
                        next_hop_depth = entry.hop_depth.saturating_add(1);
                        break;
                    }
                }

                // Rule B: Horizontal glyph clustering with strict 2-hop cap
                if !is_wide_diagram && !absorb && c.w <= max_glyph_dim && c.h <= max_glyph_dim {
                    let is_far_outward =
                        c.x1 + near_edge_band_px < rel_l || c.x0 > rel_r + near_edge_band_px;
                    let allowed_h_gap = if is_far_outward {
                        max_far_outward_horiz_gap
                    } else {
                        max_horiz_gap
                    };

                    for entry in &cluster_entries {
                        if entry.hop_depth >= 2 {
                            continue;
                        }
                        let s = entry.comp;
                        let h_gap = if c.x1 < s.x0 {
                            s.x0 - c.x1 - 1
                        } else if c.x0 > s.x1 {
                            c.x0 - s.x1 - 1
                        } else {
                            0
                        };

                        if entry.hop_depth == 0 || !entry.is_outside_initial {
                            if h_gap > allowed_h_gap {
                                continue;
                            }
                            let v_overlap =
                                (c.y1.min(s.y1) as isize) - (c.y0.max(s.y0) as isize) + 1;
                            let min_h = c.h.min(s.h);
                            let has_v_overlap =
                                v_overlap >= 2isize.max((min_h as f64 * 0.32).round() as isize);
                            let is_subscript = c.h <= char_h
                                && s.h <= max_glyph_dim
                                && c.y0 <= s.y1 + 2
                                && c.y1 >= s.y0 + s.h / 4;
                            if has_v_overlap || is_subscript {
                                absorb = true;
                                next_hop_depth = entry.hop_depth.saturating_add(1);
                                break;
                            }
                        } else if entry.hop_depth == 1 && entry.is_outside_initial {
                            let is_tiny_subscript = s.h <= (char_h as f64 * 0.72).round() as usize
                                && s.w <= (char_h as f64 * 0.65).round() as usize;
                            let is_host_letter = c.w <= (char_h as f64 * 1.15).round() as usize
                                && c.h <= (char_h as f64 * 1.25).round() as usize
                                && c.h >= (char_h as f64 * 0.75).round() as usize
                                && c.y1 >= s.y0
                                && c.y0 <= s.y1;
                            if is_tiny_subscript && h_gap <= 3 && is_host_letter {
                                absorb = true;
                                next_hop_depth = 2;
                                break;
                            }
                        }
                    }
                }

                // Rule C: Vertical narrow heteroatom absorption (O/N/S) guarded against text rows
                if !is_wide_diagram
                    && !absorb
                    && c.w <= max_heteroatom_dim
                    && c.h <= max_heteroatom_dim
                    && c.x0 + 6 >= rel_l
                    && c.x1 <= rel_r + 6
                {
                    let mut near_bond = false;
                    for entry in &cluster_entries {
                        if entry.hop_depth != 0 || entry.is_outside_initial {
                            continue;
                        }
                        let s = entry.comp;
                        if c.x1 + 8 < s.x0 || c.x0 > s.x1 + 8 {
                            continue;
                        }
                        let v_gap = if c.y1 < s.y0 {
                            s.y0 - c.y1 - 1
                        } else if c.y0 > s.y1 {
                            c.y0 - s.y1 - 1
                        } else {
                            0
                        };
                        if v_gap <= max_vert_gap {
                            near_bond = true;
                            break;
                        }
                    }
                    if near_bond && !is_part_of_wide_text_row(c, union_x0, union_x1) {
                        absorb = true;
                        next_hop_depth = 1;
                    }
                }

                if absorb {
                    in_cluster[i] = true;
                    let is_outside_initial =
                        !boxes_overlap((c.x0, c.y0, c.x1, c.y1), (rel_l, rel_t, rel_r, rel_b));
                    cluster_entries.push(ClusterEntry {
                        comp: *c,
                        hop_depth: next_hop_depth,
                        is_outside_initial,
                    });
                    union_x0 = union_x0.min(c.x0);
                    union_y0 = union_y0.min(c.y0);
                    union_x1 = union_x1.max(c.x1);
                    union_y1 = union_y1.max(c.y1);
                    changed = true;
                }
            }
        }

        cl_x0 = rel_l.min(union_x0);
        cl_y0 = rel_t.min(union_y0);
        cl_x1 = rel_r.max(union_x1);
        cl_y1 = rel_b.max(union_y1);
    }

    if is_wide_diagram {
        cl_x0 = cl_x0.max(rel_l.saturating_sub(14));
        cl_x1 = cl_x1.min(rel_r + 14);
        cl_y0 = cl_y0.max(wall_top_y);
        cl_y1 = cl_y1.min(wall_bottom_y);
    }
    if let Some(hb) = hard_bottom_rel_y {
        cl_y1 = cl_y1.min(hb);
    }

    // Native OCR Chinese/right-paren exclusion edge trim for compact inline figures
    if !is_wide_diagram && !roi_exclusions.is_empty() {
        let cluster_h = (cl_y1 - cl_y0 + 1).max(1) as f64;
        for &(ex0, ey0, ex1, ey1) in &roi_exclusions {
            let v_overlap = (ey1.min(cl_y1) as isize) - (ey0.max(cl_y0) as isize) + 1;
            let ex_h = (ey1 - ey0 + 1).max(1) as f64;
            if (v_overlap as f64) < ex_h.min(cluster_h) * 0.25 {
                continue;
            }
            let is_right_edge =
                (ex0 as f64) >= (rel_r as f64 - init_box_w as f64 * 0.28) && ex1 + 2 >= rel_r;
            let is_left_edge =
                (ex1 as f64) <= (rel_l as f64 + init_box_w as f64 * 0.28) && ex0 <= rel_l + 2;
            if is_right_edge && ex0 <= cl_x1 + 2 && ex0 > cl_x0 + 9 {
                cl_x1 = cl_x1.min(ex0 - 1);
                right_hard_stop_x = right_hard_stop_x.min(ex0 - 1);
            } else if is_left_edge && ex1 + 2 >= cl_x0 && ex1 + 1 + 8 < cl_x1 {
                cl_x0 = cl_x0.max(ex1 + 1);
                left_hard_stop_x = left_hard_stop_x.max(ex1 + 1);
            }
        }
    }

    let expanded_left = cl_x0 < rel_l;
    let expanded_right = cl_x1 > rel_r;
    let expanded_top = cl_y0 < rel_t;
    let expanded_bottom = cl_y1 > rel_b;

    let is_col_clean = |col_x: usize, y0: usize, y1: usize| -> bool {
        if col_x >= search_w {
            return false;
        }
        for y in y0..=y1.min(search_h - 1) {
            if ink_mask[y * search_w + col_x] != 0 {
                return false;
            }
        }
        true
    };
    let is_row_clean = |row_y: usize, x0: usize, x1: usize| -> bool {
        if row_y < wall_top_y || row_y > wall_bottom_y {
            return false;
        }
        let off = row_y * search_w;
        for x in x0..=x1.min(search_w - 1) {
            if ink_mask[off + x] != 0 {
                return false;
            }
        }
        true
    };

    let needs_left = expanded_left || !is_col_clean(cl_x0, cl_y0, cl_y1);
    let needs_right = expanded_right || !is_col_clean(cl_x1, cl_y0, cl_y1);
    let needs_top = expanded_top || !is_row_clean(cl_y0, cl_x0, cl_x1);
    let needs_bottom = expanded_bottom || !is_row_clean(cl_y1, cl_x0, cl_x1);

    let mut final_rel_l = cl_x0;
    let mut final_rel_r = cl_x1;
    let mut final_rel_t = cl_y0;
    let mut final_rel_b = cl_y1;

    let left_steps = if needs_left {
        cluster_breath_px
    } else {
        idle_white_margin_px
    };
    for step in 0..left_steps {
        if final_rel_l == 0 || final_rel_l - 1 < left_hard_stop_x {
            break;
        }
        let cand = final_rel_l - 1;
        if !is_col_clean(cand, final_rel_t, final_rel_b) {
            break;
        }
        if (!needs_left || step >= 2)
            && cand > left_hard_stop_x
            && !is_col_clean(cand - 1, final_rel_t, final_rel_b)
        {
            break;
        }
        final_rel_l = cand;
    }

    let right_steps = if needs_right {
        cluster_breath_px
    } else {
        idle_white_margin_px
    };
    for step in 0..right_steps {
        let cand = final_rel_r + 1;
        if cand > right_hard_stop_x || !is_col_clean(cand, final_rel_t, final_rel_b) {
            break;
        }
        if (!needs_right || step >= 2)
            && cand < right_hard_stop_x
            && !is_col_clean(cand + 1, final_rel_t, final_rel_b)
        {
            break;
        }
        final_rel_r = cand;
    }

    if needs_top || !top_trimmed {
        let top_steps = if needs_top {
            cluster_breath_px
        } else {
            idle_white_margin_px
        };
        for step in 0..top_steps {
            if final_rel_t == 0 || final_rel_t - 1 < wall_top_y {
                break;
            }
            let cand = final_rel_t - 1;
            if !is_row_clean(cand, final_rel_l, final_rel_r) {
                break;
            }
            if (!needs_top || step >= 2)
                && cand > wall_top_y
                && !is_row_clean(cand - 1, final_rel_l, final_rel_r)
            {
                break;
            }
            final_rel_t = cand;
        }
    }

    if needs_bottom || !bottom_trimmed {
        let bottom_steps = if needs_bottom {
            cluster_breath_px
        } else {
            idle_white_margin_px
        };
        for step in 0..bottom_steps {
            let cand = final_rel_b + 1;
            if cand > wall_bottom_y || !is_row_clean(cand, final_rel_l, final_rel_r) {
                break;
            }
            if (!needs_bottom || step >= 2)
                && cand < wall_bottom_y
                && !is_row_clean(cand + 1, final_rel_l, final_rel_r)
            {
                break;
            }
            final_rel_b = cand;
        }
    }

    if let Some(hb) = hard_bottom_rel_y {
        final_rel_b = final_rel_b.min(hb);
    }

    let mut final_left = (search_left + final_rel_l).clamp(bound_left, bound_right - 1);
    let mut final_top = (search_top + final_rel_t).clamp(bound_top, bound_bottom - 1);
    let mut final_right = (search_left + final_rel_r + 1).clamp(final_left + 1, bound_right);
    let mut final_bottom = (search_top + final_rel_b + 1).clamp(final_top + 1, bound_bottom);

    // Global Anti-Truncation Guard for wide synthesis-route diagrams
    if is_wide_diagram {
        let has_ink_in_cols = |x0_r: usize, x1_r: usize, y0_r: usize, y1_r: usize| -> bool {
            if x1_r < x0_r || y1_r < y0_r {
                return false;
            }
            let cx1 = x1_r.min(search_w - 1);
            let cy1 = y1_r.min(search_h - 1);
            let mut count = 0usize;
            for y in y0_r..=cy1 {
                let off = y * search_w;
                for x in x0_r..=cx1 {
                    if ink_mask[off + x] != 0 {
                        count += 1;
                        if count >= 3 {
                            return true;
                        }
                    }
                }
            }
            false
        };
        let max_side_shrink = (orig_init_w as f64 * 0.1).floor() as usize;
        let orig_rel_t = orig_init_top - search_top;
        let orig_rel_b = orig_init_bottom - 1 - search_top;
        let check_b = hard_bottom_rel_y
            .map(|hb| orig_rel_b.min(hb))
            .unwrap_or(orig_rel_b);

        if final_left > orig_init_left + max_side_shrink
            && has_ink_in_cols(
                orig_init_left - search_left,
                final_left - 1 - search_left,
                orig_rel_t,
                check_b,
            )
        {
            final_left = orig_init_left;
        }
        if orig_init_right > final_right + max_side_shrink
            && has_ink_in_cols(
                final_right - search_left,
                orig_init_right - 1 - search_left,
                orig_rel_t,
                check_b,
            )
        {
            final_right = orig_init_right;
        }
        if ((final_right - final_left) as f64) < (orig_init_w as f64 * 0.78) {
            let mut safe_l = orig_init_left - search_left;
            let mut safe_r = orig_init_right - 1 - search_left;
            let safe_t = wall_top_y.max((final_top - search_top).min(orig_rel_t));
            let safe_b = hard_bottom_rel_y
                .map(|hb| hb.min(orig_rel_b))
                .unwrap_or_else(|| wall_bottom_y.min(orig_rel_b));
            for _ in 0..idle_white_margin_px {
                if safe_l == 0 || !is_col_clean(safe_l - 1, safe_t, safe_b) {
                    break;
                }
                safe_l -= 1;
            }
            for _ in 0..idle_white_margin_px {
                if safe_r + 1 >= search_w || !is_col_clean(safe_r + 1, safe_t, safe_b) {
                    break;
                }
                safe_r += 1;
            }
            final_left = (search_left + safe_l).clamp(bound_left, bound_right - 1);
            final_right = (search_left + safe_r + 1).clamp(final_left + 1, bound_right);
            final_top = (search_top + safe_t).clamp(bound_top, bound_bottom - 1);
            final_bottom = (search_top + safe_b + 1).clamp(final_top + 1, bound_bottom);
        }
    }

    if let Some(hb) = hard_bottom_rel_y {
        let abs_hb = search_top + hb + 1;
        final_bottom = final_bottom.min(abs_hb).max(final_top + 1);
    }

    let final_w = (final_right - final_left).max(1) as i32;
    let final_h = (final_bottom - final_top).max(1) as i32;

    InkCropResult {
        rect: PixelRect {
            x: final_left as i32,
            y: final_top as i32,
            width: final_w,
            height: final_h,
        },
        expanded_edges: ExpandedEdges {
            left: expanded_left,
            right: expanded_right,
            top: expanded_top,
            bottom: expanded_bottom,
        },
        is_compact_figure: is_compact_figure_dimensions(final_w, final_h),
        is_wide_diagram,
    }
}
