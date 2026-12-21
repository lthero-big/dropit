package dev.dropit.app.ui.share

import android.app.Application
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import dev.dropit.app.core.auth.AccountCapabilityState
import dev.dropit.app.core.auth.PendingOAuthLink
import dev.dropit.app.core.network.AccessTokenInfo
import dev.dropit.app.core.network.ClipItem
import dev.dropit.app.core.network.ItemShare
import dev.dropit.app.core.network.OptionalField
import dev.dropit.app.data.account.AccountSettingsRepository
import dev.dropit.app.data.account.AdminInvite
import dev.dropit.app.data.account.AdminRoom
import dev.dropit.app.data.account.AdminUser
import dev.dropit.app.data.account.BrowserSessionInfo
import dev.dropit.app.data.account.ChangePasswordResult
import dev.dropit.app.data.account.CreatedAccessToken
import dev.dropit.app.data.account.CreatedInvite
import dev.dropit.app.data.account.DeviceCodeLookup
import dev.dropit.app.data.account.IdentitiesResponse
import dev.dropit.app.data.account.LimitAuditPage
import dev.dropit.app.data.account.LimitField
import dev.dropit.app.data.account.ManagedShare
import dev.dropit.app.data.account.ManagedShareLink
import dev.dropit.app.data.account.ManagedSharesPage
import dev.dropit.app.data.account.OAuthSettingsInfo
import dev.dropit.app.data.account.OAuthVerifyResult
import dev.dropit.app.data.account.PersonalInvitesResponse
import dev.dropit.app.data.account.RegistrationPolicyInfo
import dev.dropit.app.data.account.ResetUserPasswordResult
import dev.dropit.app.data.account.SharePresets
import dev.dropit.app.data.account.SiteSettingsInfo
import dev.dropit.app.data.account.SpaceInvite
import dev.dropit.app.data.account.SpaceInvitesResponse
import dev.dropit.app.data.account.SpaceMember
import dev.dropit.app.ui.settings.ShareLinksSubPage
import dev.dropit.app.ui.settings.ShareLinksViewModel
import dev.dropit.app.ui.theme.DropitTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(AndroidJUnit4::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(application = Application::class, sdk = [34])
class ShareDirectLinkUiTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun itemShareSheet_rendersRawTextDirectLinkForTextAndFileDirectLinkForFile() {
        val textItem = ClipItem(
            id = "txt-1",
            spaceId = "sp-1",
            kind = "text",
            text = "proxies:\n  - name: hk",
        )
        val createdTextShare = ItemShare(
            id = "sh-txt",
            itemId = textItem.id,
            token = "Ab12Cd",
            url = "https://dropit.example.com/s/Ab12Cd",
            directUrl = "https://dropit.example.com/d/Ab12Cd",
        )
        val copied = mutableListOf<String>()
        val shared = mutableListOf<String>()

        composeRule.setContent {
            DropitTheme {
                ItemShareSheet(
                    state = ItemShareUiState(
                        item = textItem,
                        latestCreatedShare = createdTextShare,
                        shares = listOf(createdTextShare),
                    ),
                    nowMs = 1_700_000_000_000L,
                    resolveShareUrl = { it.url },
                    resolveDirectUrl = { it.directUrl },
                    onSelectExpiresIn = {},
                    onSelectMaxViews = {},
                    onCreateShare = {},
                    onRevokeShare = {},
                    onCopyUrl = { copied.add(it) },
                    onSystemShareUrl = { shared.add(it) },
                    onOpenSharePresets = {},
                    onDismiss = {},
                )
            }
        }
        composeRule.waitForIdle()

        composeRule.onNodeWithText("分享页短链").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("纯文本直链").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("打开直接显示纯文本原始内容，与分享页共用有效期和次数上限").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("https://dropit.example.com/d/Ab12Cd").performScrollTo().assertIsDisplayed()
        composeRule.onAllNodesWithText("文件直链").assertCountEquals(0)

        // Second "复制链接" / "系统分享" belongs to the direct link block
        composeRule.onAllNodesWithText("复制链接")[1].performScrollTo().performClick()
        composeRule.onAllNodesWithText("系统分享")[1].performScrollTo().performClick()
        assertEquals(listOf("https://dropit.example.com/d/Ab12Cd"), copied)
        assertEquals(listOf("https://dropit.example.com/d/Ab12Cd"), shared)
    }

    @Test
    fun itemShareSheet_preservesFileDirectLinkCopyForFiles() {
        val fileItem = ClipItem(
            id = "file-1",
            spaceId = "sp-1",
            kind = "file",
            filename = "report.pdf",
            size = 2048L,
        )
        val createdFileShare = ItemShare(
            id = "sh-file",
            itemId = fileItem.id,
            token = "Xy98Za",
            url = "https://dropit.example.com/s/Xy98Za",
            directUrl = "https://dropit.example.com/d/Xy98Za",
        )

        composeRule.setContent {
            DropitTheme {
                ItemShareSheet(
                    state = ItemShareUiState(
                        item = fileItem,
                        latestCreatedShare = createdFileShare,
                        shares = listOf(createdFileShare),
                    ),
                    nowMs = 1_700_000_000_000L,
                    resolveShareUrl = { it.url },
                    resolveDirectUrl = { it.directUrl },
                    onSelectExpiresIn = {},
                    onSelectMaxViews = {},
                    onCreateShare = {},
                    onRevokeShare = {},
                    onCopyUrl = {},
                    onSystemShareUrl = {},
                    onOpenSharePresets = {},
                    onDismiss = {},
                )
            }
        }
        composeRule.waitForIdle()

        composeRule.onNodeWithText("文件直链").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("打开即下载，与分享页共用有效期和次数上限").performScrollTo().assertIsDisplayed()
        composeRule.onAllNodesWithText("纯文本直链").assertCountEquals(0)
    }

    @Test
    fun shareLinksSubPage_rendersDirectCopyButtonsLegacyHintExcludesBundleAndShowsInteractiveDirectBox() {
        val repo = UiFakeAccountSettingsRepository(
            shares = listOf(
                ManagedShare(
                    id = "sh-txt",
                    itemId = "it-1",
                    state = "active",
                    copyStatus = "available",
                    sourceKind = "text",
                    sourceName = "sub.yaml",
                    createdAt = 1_700_000_000_000L,
                ),
                ManagedShare(
                    id = "sh-file",
                    itemId = "it-2",
                    state = "active",
                    copyStatus = "available",
                    sourceKind = "file",
                    sourceName = "bundle.zip",
                    createdAt = 1_700_000_000_000L,
                ),
                ManagedShare(
                    id = "sh-bundle",
                    itemId = "it-3",
                    state = "active",
                    copyStatus = "available",
                    sourceKind = "bundle",
                    sourceName = "打包合集",
                    createdAt = 1_700_000_000_000L,
                ),
                ManagedShare(
                    id = "sh-legacy",
                    itemId = "it-4",
                    state = "active",
                    copyStatus = "legacy",
                    sourceKind = "text",
                    sourceName = "历史旧分享",
                    createdAt = 1_700_000_000_000L,
                ),
            ),
            links = mapOf(
                "sh-txt" to ManagedShareLink(
                    url = "https://dropit.example.com/s/Txt001",
                    directUrl = "https://dropit.example.com/d/Txt001",
                ),
                "sh-file" to ManagedShareLink(
                    url = "https://dropit.example.com/s/Fil002",
                    directUrl = "https://dropit.example.com/d/Fil002",
                ),
                "sh-bundle" to ManagedShareLink(
                    url = "https://dropit.example.com/s/Bnd003",
                    directUrl = null,
                ),
            ),
        )
        val viewModel = ShareLinksViewModel(
            repository = repo,
            ioDispatcher = Dispatchers.Main.immediate,
        )

        composeRule.setContent {
            DropitTheme {
                ShareLinksSubPage(
                    viewModel = viewModel,
                    onBack = {},
                    onReauthenticate = {},
                )
            }
        }
        composeRule.waitForIdle()

        // Text & file show distinct direct copy buttons; bundle has no direct button; legacy shows unrecoverable hint
        composeRule.onNodeWithText("复制纯文本直链").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("复制文件直链").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("旧版本链接无法恢复，可从原条目重新分享。").performScrollTo().assertIsDisplayed()
        // Only the 3 available shares (text, file, bundle) render "复制短链" — not legacy
        composeRule.onAllNodesWithText("复制短链").assertCountEquals(3)

        // Clicking "复制纯文本直链" copies directUrl to clipboard and opens the interactive top direct link box
        composeRule.onNodeWithText("复制纯文本直链").performScrollTo().performClick()
        composeRule.waitForIdle()

        val clipboard = ApplicationProvider.getApplicationContext<Context>()
            .getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        assertEquals("https://dropit.example.com/d/Txt001", clipboard.primaryClip?.getItemAt(0)?.text?.toString())

        composeRule.onNodeWithText("最近提取的分享短链").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("纯文本直链").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("https://dropit.example.com/d/Txt001").performScrollTo().assertIsDisplayed()
        // Both short-link box and direct-link box provide interactive Copy & Share buttons
        composeRule.onAllNodesWithText("复制").assertCountEquals(2)
        composeRule.onAllNodesWithText("分享").assertCountEquals(2)
    }

    private class UiFakeAccountSettingsRepository(
        private val shares: List<ManagedShare>,
        private val links: Map<String, ManagedShareLink>,
    ) : AccountSettingsRepository {
        override val accountCapability: StateFlow<AccountCapabilityState> =
            MutableStateFlow(AccountCapabilityState.Ready(hasAdminScope = false))

        override suspend fun getSharePresets(): SharePresets = SharePresets()
        override suspend fun saveSharePresets(days: List<Int>, views: List<Int>, hours: List<Int>, months: List<Int>): SharePresets = SharePresets()
        override suspend fun listManagedShares(cursor: String?): ManagedSharesPage = ManagedSharesPage(shares = shares)
        override suspend fun getManagedShareLink(shareId: String): ManagedShareLink =
            links[shareId] ?: error("Missing link for $shareId")
        override suspend fun revokeManagedShare(shareId: String) = Unit
        override suspend fun deleteManagedShare(shareId: String) = Unit
        override suspend fun listSpaceMembers(spaceId: String): List<SpaceMember> = emptyList()
        override suspend fun updateSpaceMemberRole(spaceId: String, userId: String, role: String): List<SpaceMember> = emptyList()
        override suspend fun removeSpaceMember(spaceId: String, userId: String) = Unit
        override suspend fun leaveSpace(spaceId: String) = Unit
        override suspend fun listSpaceInvites(spaceId: String): SpaceInvitesResponse = SpaceInvitesResponse()
        override suspend fun createSpaceInvite(spaceId: String, role: String, maxUses: Int, expiresInHours: Int): SpaceInvite = throw UnsupportedOperationException()
        override suspend fun revokeSpaceInvite(spaceId: String, inviteId: String) = Unit
        override suspend fun listPersonalInvites(): PersonalInvitesResponse = PersonalInvitesResponse()
        override suspend fun createPersonalInvite(expiresInHours: Int): CreatedInvite = throw UnsupportedOperationException()
        override suspend fun revokePersonalInvite(id: String) = Unit
        override suspend fun listSessions(): List<BrowserSessionInfo> = emptyList()
        override suspend fun revokeSession(id: String) = Unit
        override suspend fun revokeOtherSessions(): Int = 0
        override suspend fun listTokens(): List<AccessTokenInfo> = emptyList()
        override suspend fun createToken(name: String, scopes: List<String>, expiresInDays: Int?): CreatedAccessToken = throw UnsupportedOperationException()
        override suspend fun updateToken(id: String, name: String) = Unit
        override suspend fun revokeToken(id: String, purge: Boolean) = Unit
        override suspend fun lookupDeviceCode(userCode: String, verificationId: String?): DeviceCodeLookup = throw UnsupportedOperationException()
        override suspend fun approveDeviceCode(userCode: String, verificationId: String?) = Unit
        override suspend fun denyDeviceCode(userCode: String, verificationId: String?) = Unit
        override suspend fun changePassword(currentPassword: String?, newPassword: String): ChangePasswordResult = ChangePasswordResult()
        override suspend fun listIdentities(): IdentitiesResponse = IdentitiesResponse()
        override suspend fun unlinkIdentity(provider: String) = Unit
        override suspend fun startAppOAuthLink(provider: String): PendingOAuthLink = throw UnsupportedOperationException()
        override suspend fun listUsers(): List<AdminUser> = emptyList()
        override suspend fun createUser(email: String, name: String?, role: String, quotaBytes: Long?, temporaryPassword: Boolean): AdminUser = throw UnsupportedOperationException()
        override suspend fun updateUser(userId: String, name: OptionalField<String>, role: OptionalField<String>, disabled: OptionalField<Boolean>, quotaBytes: OptionalField<Long?>, inviteLimit: OptionalField<Int?>) = Unit
        override suspend fun resetUserPassword(userId: String): ResetUserPasswordResult = throw UnsupportedOperationException()
        override suspend fun logoutUser(userId: String) = Unit
        override suspend fun listAdminInvites(): List<AdminInvite> = emptyList()
        override suspend fun createAdminInvite(kind: String, spaceId: String?, maxUses: Int, expiresInHours: Int?): CreatedInvite = throw UnsupportedOperationException()
        override suspend fun revokeAdminInvite(inviteId: String) = Unit
        override suspend fun getRegistrationPolicy(): RegistrationPolicyInfo = RegistrationPolicyInfo("invite")
        override suspend fun updateRegistrationPolicy(policy: String): RegistrationPolicyInfo = RegistrationPolicyInfo(policy)
        override suspend fun getLimits(): Map<String, LimitField> = emptyMap()
        override suspend fun updateLimits(patch: Map<String, Long?>): Map<String, LimitField> = emptyMap()
        override suspend fun getLimitsAudit(limit: Int?, cursor: Long?): LimitAuditPage = LimitAuditPage()
        override suspend fun listAdminRooms(): List<AdminRoom> = emptyList()
        override suspend fun unlockRoom(roomId: String) = Unit
        override suspend fun closeRoom(roomId: String) = Unit
        override suspend fun reopenRoom(roomId: String) = Unit
        override suspend fun deleteRoom(roomId: String) = Unit
        override suspend fun getSiteSettings(): SiteSettingsInfo = SiteSettingsInfo()
        override suspend fun updateSiteSettings(origin: String?, confirm: Boolean): SiteSettingsInfo = SiteSettingsInfo()
        override suspend fun getOAuthSettings(): OAuthSettingsInfo = OAuthSettingsInfo()
        override suspend fun updateOAuthProvider(provider: String, clientId: String, clientSecret: String?, enabled: Boolean): OAuthSettingsInfo = OAuthSettingsInfo()
        override suspend fun deleteOAuthProvider(provider: String): OAuthSettingsInfo = OAuthSettingsInfo()
        override suspend fun verifyOAuthProvider(provider: String): OAuthVerifyResult = OAuthVerifyResult(true, "CREDENTIALS_OK")
    }
}
