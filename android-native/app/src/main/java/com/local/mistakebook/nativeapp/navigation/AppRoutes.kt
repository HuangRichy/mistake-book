package com.local.mistakebook.nativeapp.navigation

import kotlinx.serialization.Serializable

@Serializable
data object RootTabsRoute

@Serializable
data class BBoxEditorRoute(val pageId: String)

@Serializable
data class MaskEraserRoute(val pageId: String)

@Serializable
data class QuestionDetailRoute(val questionId: String)

@Serializable
data object OnnxModelsRoute

@Serializable
data object SyncSettingsRoute
